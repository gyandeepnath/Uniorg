#!/bin/bash
# usage: run.sh <migration.sql or none>
DB=t$$; P="psql -h /tmp -p 55432 -U postgres -v ON_ERROR_STOP=1 -qAt"
$P -c "drop database if exists $DB" -c "create database $DB" >/dev/null
$P -d $DB -f "$(dirname "$0")/base.sql" >/dev/null || exit 2
[ "$1" != none ] && { $P -d $DB -f "$1" >/dev/null || { echo "migration failed"; exit 2; }; }
pass=0; fail=0
# t <name> <expect: ok|err|value> <uid> <sql> [expected value]
t() { local name="$1" exp="$2" uid="$3" sql="$4" want="$5"
  out=$(psql -h /tmp -p 55432 -U postgres -d $DB -qAt -v ON_ERROR_STOP=1 2>&1 <<SQL
begin;
set local role authenticated;
select set_config('request.jwt.claim.sub','$uid',true) \gset
$sql
rollback;
SQL
); rc=$?
  ok=0
  case $exp in ok) [ $rc = 0 ] && ok=1;; err) [ $rc != 0 ] && ok=1;; val) [ $rc = 0 ] && [ "$(echo "$out"|tail -1)" = "$want" ] && ok=1;; esac
  if [ $ok = 1 ]; then pass=$((pass+1)); echo "PASS $name"; else fail=$((fail+1)); echo "FAIL $name (rc=$rc out=$(echo "$out"|tail -2|tr '\n' ' '))"; fi; }
ADTU=11111111-0000-0000-0000-000000000001
A1=aaaaaaaa-0000-0000-0000-000000000001; A2=aaaaaaaa-0000-0000-0000-000000000002
G=bbbbbbbb-0000-0000-0000-000000000001; UNC=bbbbbbbb-0000-0000-0000-000000000002
EVIL=bbbbbbbb-0000-0000-0000-000000000003; NOT=bbbbbbbb-0000-0000-0000-000000000004; CL=bbbbbbbb-0000-0000-0000-000000000005
CLOSED=11111111-0000-0000-0000-000000000002
JOIN="update user_profiles set institution_id='$ADTU' where id=auth.uid();"
SEE="select count(*) from tasks where title='ADTU exam duty roster';"
# Outsider attacks
t "gmail account tries to join ADTU, then reads its shared task" val $G "do \$\$ begin update user_profiles set institution_id='$ADTU' where id=auth.uid(); exception when others then null; end \$\$; $SEE" 0
t "gmail account update to ADTU is refused" err $G "$JOIN"
t "gmail account inserts a new profile already in ADTU" err bbbbbbbb-0000-0000-0000-000000000009 "insert into user_profiles(id,email,institution_id) values (auth.uid(),'z@adtu.in','$ADTU');"
t "gmail account upsert (app path) with ADTU" err $G "insert into user_profiles(id,email,institution_id) values (auth.uid(),'outsider@gmail.com','$ADTU') on conflict (id) do update set institution_id=excluded.institution_id;"
t "faking profile email as adtu.in does not help" err $G "update user_profiles set email='me@adtu.in', institution_id='$ADTU' where id=auth.uid();"
t "unconfirmed adtu.in account refused" err $UNC "$JOIN"
t "lookalike domain adtu.in.evil.com refused" err $EVIL "$JOIN"
t "lookalike domain notadtu.in refused" err $NOT "$JOIN"
t "inactive institution refused for its own domain" err $CL "update user_profiles set institution_id='$CLOSED' where id=auth.uid();"
t "cannot change another person's row" val $G "with u as (update user_profiles set institution_id=null where id='$A1' returning 1) select count(*) from u;" 0
t "outsider cannot see ADTU departments" val $G "select count(*) from departments;" 0
t "outsider cannot ask about other people" err $G "select public.uniorg_domain_allows('$A1','$ADTU');"
# Colleagues still work
t "adtu.in colleague (upper-case email) links null->ADTU" ok $A2 "update user_profiles set institution_id='$ADTU' where id=auth.uid() and institution_id is null;"
t "linked colleague sees colleague's shared task" val $A2 "$JOIN $SEE" 1
t "linked colleague cannot see private task" val $A2 "$JOIN select count(*) from tasks where title='Private note';" 0
t "linked colleague sees ADTU departments" val $A2 "$JOIN select count(*) from departments;" 1
t "existing member's profile save (upsert, same value) works" ok $A1 "insert into user_profiles(id,email,institution_id,full_name) values (auth.uid(),'teacher1@adtu.in','$ADTU','T1') on conflict (id) do update set institution_id=excluded.institution_id, full_name=excluded.full_name;"
t "existing member can leave (set null)" ok $A1 "update user_profiles set institution_id=null where id=auth.uid();"
t "existing member's other edits work" ok $A1 "update user_profiles set full_name='Dr T1' where id=auth.uid();"
t "member can check own eligibility" val $A2 "select public.uniorg_i_can_join('$ADTU');" t
# Links made before the fix / email moved off domain
SETBAD="reset role; update user_profiles set institution_id='$ADTU' where id='$G'; set local role authenticated;"
t "old gmail link (made before fix) gets no shared view" val $G "$SETBAD $SEE" 0
t "old gmail link: its 'institution' task is hidden from ADTU" val $A1 "$SETBAD reset role; insert into tasks(user_id,institution_id,title,visibility) values ('$G','$ADTU','spam','institution'); set local role authenticated; select count(*) from tasks where title='spam';" 0
t "member whose sign-in email moves to gmail loses the view" val $A2 "$JOIN reset role; update auth.users set email='t2@gmail.com' where id='$A2'; set local role authenticated; $SEE" 0
t "server-side (service role) writes are not blocked" ok $G "reset role; set local role service_role; update user_profiles set institution_id='$ADTU' where id='$G';"
echo "passed $pass, failed $fail"
$P -c "drop database $DB" >/dev/null

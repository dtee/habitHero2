#!/usr/bin/env bash
# Habit Hero QA battery — exercises every flow against the live server + DB + AdGuard.
# Usage: bash qa/run.sh
# Captures PASS/FAIL per assertion into qa/results.txt and qa/findings.md
set -u
cd "$(dirname "$0")/.."

BASE="http://localhost:3000"
AGH="http://10.22.33.2"
AGH_AUTH="Authorization: Basic ZHRlZTpTYXNlcjEyIUA="
export PGPASSWORD=$(cut -d: -f5 "$HOME/.pgpass")
export PGURL="postgres://postgres:$PGPASSWORD@10.22.33.9:5432/habithero_dev"

PASS=0; FAIL=0
RESULTS="qa/results.txt"
mkdir -p qa
: > "$RESULTS"

log() { echo "$1" | tee -a "$RESULTS"; }
pass() { PASS=$((PASS+1)); log "PASS  $1"; }
fail() { FAIL=$((FAIL+1)); log "FAIL  $1"; }

# Helper: extract a JSON field from a JSON string via python.
# $1 = JSON string, $2 = dot-path like .redirect or .user.role
# Walks nested dicts/lists; prints "" when the path is missing (so callers
# can compare against an expected value).
jget() {
  python3 - "$1" "$2" <<'PY'
import json, sys
raw, path = sys.argv[1], sys.argv[2]
try:
    d = json.loads(raw)
except Exception:
    print("")
    sys.exit(0)
# .a.b.c  ->  ["a","b","c"]; leading dot stripped
parts = [p for p in path.split(".") if p]
cur = d
try:
    for p in parts:
        cur = cur[p]
except (KeyError, IndexError, TypeError):
    print("")
    sys.exit(0)
print(cur if cur is not None else "")
PY
}

echo "=== Habit Hero QA battery ===" | tee -a "$RESULTS"
echo "Server: $BASE | AdGuard: $AGH" | tee -a "$RESULTS"

# ---------- Reset baseline: force block, no active passes/bypasses ----------
# NOTE: test DB only. We wipe the ledger so balance math is deterministic.
psql "$PGURL" -q -c "UPDATE access_redemptions SET status='EXPIRED' WHERE status IN ('ACTIVE','SCHEDULED');" 2>/dev/null
psql "$PGURL" -q -c "UPDATE manual_bypass SET status='EXPIRED' WHERE status='ACTIVE';" 2>/dev/null
psql "$PGURL" -q -c "UPDATE device_groups SET force_blackout=false;" 2>/dev/null
psql "$PGURL" -q -c "DELETE FROM credit_ledger;" 2>/dev/null
psql "$PGURL" -q -c "DELETE FROM work_submissions;" 2>/dev/null
sleep 32  # let scheduler re-sync to block state

# ---------- T01: Auth ----------
log "--- T01 Auth ---"
# Valid kid login
KID=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' -d '{"username":"raiden","password":"change-me-kid"}' -c /tmp/qa_kid.txt)
[ "$(jget "$KID" ".redirect")" = "/" ] && pass "kid login redirects to /" || fail "kid login redirect: $KID"
[ "$(jget "$KID" ".user.role")" = "KID" ] && pass "kid role=KID" || fail "kid role: $KID"
# Valid admin login
ADM=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' -d '{"username":"admin","password":"change-me-admin"}' -c /tmp/qa_adm.txt)
[ "$(jget "$ADM" ".redirect")" = "/admin" ] && pass "admin login redirects to /admin" || fail "admin redirect: $ADM"
# Wrong password -> 401
BAD=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/auth/login" -H 'Content-Type: application/json' -d '{"username":"raiden","password":"wrong"}')
[ "$BAD" = "401" ] && pass "wrong password -> 401" || fail "wrong password got $BAD"
# Unauthenticated /api/me -> 401
UNAUTH=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/me")
[ "$UNAUTH" = "401" ] && pass "unauthenticated /api/me -> 401" || fail "unauth /api/me got $UNAUTH"
# Kid cannot hit admin route -> 403
KIDADMIN=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/admin/submissions" -b /tmp/qa_kid.txt)
[ "$KIDADMIN" = "403" ] && pass "kid blocked from admin route (403)" || fail "kid admin access got $KIDADMIN"

# ---------- T02: Credit submission + cap ----------
log "--- T02 Submissions & caps ---"
MATH_ID=$(psql "$PGURL" -t -A -c "SELECT id FROM work_types WHERE name='Math Problems';")
# Submit 5 math problems (1 cr each, cap 20) -> 5 credits
SUB=$(curl -s -X POST "$BASE/api/submissions" -H 'Content-Type: application/json' -b /tmp/qa_kid.txt -d "{\"workTypeId\":\"$MATH_ID\",\"units\":5}")
CR=$(jget "$SUB" ".credits")
[ "$CR" = "5" ] && pass "submit 5 math -> 5 credits" || fail "math credits got $CR ($SUB)"
# Submit past cap: Math cap=20, already 5 used; submit 20 more -> should cap at 15 remaining
SUB2=$(curl -s -X POST "$BASE/api/submissions" -H 'Content-Type: application/json' -b /tmp/qa_kid.txt -d "{\"workTypeId\":\"$MATH_ID\",\"units\":20}")
CR2=$(jget "$SUB2" ".credits")
CAP2=$(jget "$SUB2" ".capped")
# 5 used + 20 claimed, cap 20 -> remaining 15 -> 15 credits, capped=true
[ "$CR2" = "15" ] && [ "$CAP2" = "True" ] && pass "over-cap submission clamps to 15 + capped=true" || fail "cap clamp got credits=$CR2 capped=$CAP2 ($SUB2)"
# Negative/zero units -> 400
BADU=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/submissions" -H 'Content-Type: application/json' -b /tmp/qa_kid.txt -d "{\"workTypeId\":\"$MATH_ID\",\"units\":0}")
[ "$BADU" = "400" ] && pass "units=0 -> 400" || fail "units=0 got $BADU"
# Invalid workTypeId -> should be 4xx NOT crash (this crashed the server before)
INVALID=$(curl -s -o /dev/null -w "%{http_code}" --max-time 8 -X POST "$BASE/api/submissions" -H 'Content-Type: application/json' -b /tmp/qa_kid.txt -d '{"workTypeId":"00000000-0000-0000-0000-000000000000","units":5}')
if [ "$INVALID" = "400" ] || [ "$INVALID" = "404" ]; then pass "invalid workTypeId -> 4xx (no crash)"; else fail "invalid workTypeId got $INVALID"; fi
# Server still alive after invalid submit?
ALIVE=$(curl -s --max-time 3 -o /dev/null -w "%{http_code}" "$BASE/health")
[ "$ALIVE" = "200" ] && pass "server alive after invalid submit" || fail "server dead after invalid submit"

# ---------- T03: Approval flow ----------
log "--- T03 Approval ---"
PEND=$(curl -s "$BASE/api/admin/submissions" -b /tmp/qa_adm.txt | python3 -c "import json,sys; print(len(json.load(sys.stdin)['submissions']))")
[ "$PEND" -ge 1 ] && pass "pending submissions visible to admin ($PEND)" || fail "no pending submissions"
# Approve one
SID=$(curl -s "$BASE/api/admin/submissions" -b /tmp/qa_adm.txt | python3 -c "import json,sys; print(json.load(sys.stdin)['submissions'][0]['id'])")
APPROVED=$(curl -s -X POST "$BASE/api/admin/submissions/$SID/approve" -H 'Content-Type: application/json' -b /tmp/qa_adm.txt -d '{}')
[ "$(jget "$APPROVED" ".ok")" = "True" ] && pass "approve -> ok" || fail "approve: $APPROVED"
# Double-approve -> 404 (not pending anymore)
DUP=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/admin/submissions/$SID/approve" -H 'Content-Type: application/json' -b /tmp/qa_adm.txt -d '{}')
[ "$DUP" = "404" ] && pass "double-approve -> 404" || fail "double-approve got $DUP"
# Reject path
SUB3=$(curl -s -X POST "$BASE/api/submissions" -H 'Content-Type: application/json' -b /tmp/qa_kid.txt -d "{\"workTypeId\":\"$MATH_ID\",\"units\":3}")
SID3=$(jget "$SUB3" ".submissionId")
REJ=$(curl -s -X POST "$BASE/api/admin/submissions/$SID3/reject" -H 'Content-Type: application/json' -b /tmp/qa_adm.txt -d '{"reason":"not enough proof"}')
[ "$(jget "$REJ" ".ok")" = "True" ] && pass "reject -> ok" || fail "reject: $REJ"

# ---------- T04: Balance + ledger ----------
log "--- T04 Balance & ledger ---"
BAL=$(curl -s "$BASE/api/me" -b /tmp/qa_kid.txt | python3 -c "import json,sys; print(json.load(sys.stdin)['balance'])")
# After wipe: only the approved submission (5 credits) counts toward balance.
# The 15-cap submission is still PENDING; the rejected one counts 0.
[ "$BAL" = "5" ] && pass "balance reflects approved ledger (5)" || fail "balance got $BAL"
# Ledger is append-only: no UPDATE/DELETE happened, sum matches
LEDGER_SUM=$(psql "$PGURL" -t -A -c "SELECT COALESCE(SUM(delta),0) FROM credit_ledger;")
[ "$LEDGER_SUM" = "$BAL" ] && pass "ledger SUM == balance (append-only integrity)" || fail "ledger sum $LEDGER_SUM != balance $BAL"

# ---------- T05: Redemption happy path ----------
log "--- T05 Redemption ---"
# Give credits via admin override
KID_ID=$(psql "$PGURL" -t -A -c "SELECT id FROM users WHERE username='raiden';")
OVR=$(curl -s -X POST "$BASE/api/admin/overrides" -H 'Content-Type: application/json' -b /tmp/qa_adm.txt -d "{\"userId\":\"$KID_ID\",\"delta\":100,\"reason\":\"QA bonus\"}")
[ "$(jget "$OVR" ".ok")" = "True" ] && pass "admin override -> ok" || fail "override: $OVR"
# Override without reason -> 400
NOREASON=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/admin/overrides" -H 'Content-Type: application/json' -b /tmp/qa_adm.txt -d "{\"userId\":\"$KID_ID\",\"delta\":10}")
[ "$NOREASON" = "400" ] && pass "override w/o reason -> 400" || fail "override w/o reason got $NOREASON"
# Redeem Quick 30 (30 cr)
Q30=$(psql "$PGURL" -t -A -c "SELECT id FROM access_packages WHERE name='Quick 30';")
RED=$(curl -s -X POST "$BASE/api/redemptions" -H 'Content-Type: application/json' -b /tmp/qa_kid.txt -d "{\"packageId\":\"$Q30\"}")
RN=$(jget "$RED" ".packageName")
[ "$RN" = "Quick 30" ] && pass "redeem Quick 30 -> success" || fail "redeem: $RED"
# Balance after = 105 - 30 = 75 (100 bonus + 5 prior - 30)
BAL2=$(curl -s "$BASE/api/me" -b /tmp/qa_kid.txt | python3 -c "import json,sys; print(json.load(sys.stdin)['balance'])")
[ "$BAL2" = "75" ] && pass "balance after redeem = 75" || fail "balance after redeem got $BAL2"
# AdGuard: block-all rule should be GONE (unlocked)
sleep 2
AGH_RULES=$(curl -s --max-time 8 -H "$AGH_AUTH" "$AGH/control/filtering/status" | python3 -c "import json,sys; print(json.dumps(json.load(sys.stdin).get('user_rules') or []))")
echo "  AdGuard rules after redeem: $AGH_RULES" | tee -a "$RESULTS"
echo "$AGH_RULES" | grep -q '\*\$ctag=user_child' && fail "block-all still present after unlock" || pass "block-all removed after unlock"

# ---------- T06: No stacking ----------
log "--- T06 No-stacking ---"
RED2=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/redemptions" -H 'Content-Type: application/json' -b /tmp/qa_kid.txt -d "{\"packageId\":\"$Q30\"}")
[ "$RED2" = "409" ] && pass "second redeem while active -> 409" || fail "no-stacking got $RED2"

# ---------- T07: Not enough credits ----------
log "--- T07 Insufficient credits ---"
# Balance is 75; Afternoon Block costs 120 -> should 400
AF=$(psql "$PGURL" -t -A -c "SELECT id FROM access_packages WHERE name='Afternoon Block';")
INSUF=$(curl -s -X POST "$BASE/api/redemptions" -H 'Content-Type: application/json' -b /tmp/qa_kid.txt -d "{\"packageId\":\"$AF\"}")
# But stacking blocks first (409). To test insufficiency cleanly, expire the pass first.
psql "$PGURL" -q -c "UPDATE access_redemptions SET status='EXPIRED' WHERE status='ACTIVE';" 2>/dev/null
sleep 1
INSUF2=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/redemptions" -H 'Content-Type: application/json' -b /tmp/qa_kid.txt -d "{\"packageId\":\"$AF\"}")
[ "$INSUF2" = "400" ] && pass "redeem with insufficient balance -> 400" || fail "insufficient got $INSUF2"

# ---------- T08: Fixed window redemption (Morning Block) ----------
log "--- T08 Fixed window ---"
MB=$(psql "$PGURL" -t -A -c "SELECT id FROM access_packages WHERE name='Morning Block';")
# Top up enough
curl -s -X POST "$BASE/api/admin/overrides" -H 'Content-Type: application/json' -b /tmp/qa_adm.txt -d "{\"userId\":\"$KID_ID\",\"delta\":200,\"reason\":\"QA topup\"}" >/dev/null
MBRED=$(curl -s -X POST "$BASE/api/redemptions" -H 'Content-Type: application/json' -b /tmp/qa_kid.txt -d "{\"packageId\":\"$MB\"}")
MBSTATUS=$(psql "$PGURL" -t -A -c "SELECT status FROM access_redemptions WHERE package_id='$MB' ORDER BY created_at DESC LIMIT 1;")
echo "  Morning Block redemption status: $MBSTATUS" | tee -a "$RESULTS"
# Morning block window 09:00-11:00. Current time ~15:xx local -> window passed today -> schedules tomorrow -> SCHEDULED
[ "$MBSTATUS" = "SCHEDULED" ] && pass "fixed window past-today -> SCHEDULED (tomorrow)" || fail "fixed window status got $MBSTATUS"

# ---------- T09: Emergency bypass ----------
log "--- T09 Emergency bypass ---"
GROUP=$(psql "$PGURL" -t -A -c "SELECT id FROM device_groups;")
# Ensure blocked state (expire everything)
psql "$PGURL" -q -c "UPDATE access_redemptions SET status='EXPIRED' WHERE status IN ('ACTIVE','SCHEDULED');" 2>/dev/null
sleep 32
BYPASS=$(curl -s -X POST "$BASE/api/admin/bypass" -H 'Content-Type: application/json' -b /tmp/qa_adm.txt -d "{\"groupId\":\"$GROUP\",\"minutes\":15,\"reason\":\"online class\"}")
[ "$(jget "$BYPASS" ".ok")" = "True" ] && pass "create bypass -> ok" || fail "bypass: $BYPASS"
# Bypass without reason -> 400
NOREAS=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/admin/bypass" -H 'Content-Type: application/json' -b /tmp/qa_adm.txt -d "{\"groupId\":\"$GROUP\",\"minutes\":15}")
[ "$NOREAS" = "400" ] && pass "bypass w/o reason -> 400" || fail "bypass w/o reason got $NOREAS"
# Bypass does NOT touch ledger/credits
BALBEFORE=$(curl -s "$BASE/api/me" -b /tmp/qa_kid.txt | python3 -c "import json,sys; print(json.load(sys.stdin)['balance'])")
sleep 2
AGH_RULES2=$(curl -s --max-time 8 -H "$AGH_AUTH" "$AGH/control/filtering/status" | python3 -c "import json,sys; print(json.dumps(json.load(sys.stdin).get('user_rules') or []))")
echo "$AGH_RULES2" | grep -q '\*\$ctag=user_child' && fail "block-all still present during bypass" || pass "bypass unlocks (block-all removed)"
# Ledger unchanged by bypass
BALAFTER=$(curl -s "$BASE/api/me" -b /tmp/qa_kid.txt | python3 -c "import json,sys; print(json.load(sys.stdin)['balance'])")
[ "$BALAFTER" = "$BALBEFORE" ] && pass "bypass does not debit credits" || fail "bypass changed balance $BALBEFORE->$BALAFTER"

# ---------- T10: Force blackout kill-switch (spec gap) ----------
log "--- T10 Force blackout ---"
# spec.md §3.B.1 requires "Force Blackout Now" button; ui-flows.md §2 Quick Override lists it.
# Check if there's an API endpoint to toggle force_blackout:
FB=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/admin/force-blackout" -H 'Content-Type: application/json' -b /tmp/qa_adm.txt -d '{}')
echo "  POST /api/admin/force-blackout -> $FB" | tee -a "$RESULTS"
[ "$FB" = "200" ] && pass "force-blackout endpoint exists" || fail "GAP: no force-blackout endpoint (got $FB) — spec.md §3.B.1 requires it"

# ---------- T11: Whitelist CRUD ----------
log "--- T11 Whitelist ---"
WL=$(curl -s "$BASE/api/admin/whitelist" -b /tmp/qa_adm.txt | python3 -c "import json,sys; print(len(json.load(sys.stdin)['whitelist']))")
[ "$WL" -ge 1 ] && pass "whitelist has domains ($WL)" || fail "whitelist empty"
# Add a domain
ADDW=$(curl -s -X POST "$BASE/api/admin/whitelist" -H 'Content-Type: application/json' -b /tmp/qa_adm.txt -d "{\"groupId\":\"$GROUP\",\"domain\":\"example.edu\",\"category\":\"Education\"}")
[ "$(jget "$ADDW" ".ok")" = "True" ] && pass "add whitelist domain -> ok" || fail "add whitelist: $ADDW"
# Verify it appears in AdGuard rules
sleep 2
AGH_RULES3=$(curl -s --max-time 8 -H "$AGH_AUTH" "$AGH/control/filtering/status" | python3 -c "import json,sys; print(json.dumps(json.load(sys.stdin).get('user_rules') or []))")
echo "$AGH_RULES3" | grep -q "example.edu" && pass "new whitelist domain pushed to AdGuard" || fail "whitelist domain not in AdGuard rules"
# Remove it
WLID=$(psql "$PGURL" -t -A -c "SELECT id FROM whitelist_domains WHERE domain='example.edu';")
DELW=$(curl -s -o /dev/null -w "%{http_code}" -X DELETE "$BASE/api/admin/whitelist/$WLID" -b /tmp/qa_adm.txt)
[ "$DELW" = "200" ] && pass "remove whitelist domain -> 200" || fail "remove whitelist got $DELW"

# ---------- T12: Settings ----------
log "--- T12 Settings ---"
SET=$(curl -s "$BASE/api/admin/settings" -b /tmp/qa_adm.txt)
# Secrets must NOT be exposed (only *Set booleans)
echo "$SET" | grep -qi "Saser12" && fail "LEAK: secret value exposed in settings API" || pass "settings API does not leak secret values"
[ "$(jget "$SET" ".adguardUsernameSet")" = "True" ] && pass "adguard username reported as set" || fail "adguard username set flag wrong"
# Save a setting
SAVE=$(curl -s -X POST "$BASE/api/admin/settings" -H 'Content-Type: application/json' -b /tmp/qa_adm.txt -d '{"key":"timezone","value":"America/Los_Angeles","isSecret":false}')
[ "$(jget "$SAVE" ".ok")" = "True" ] && pass "save setting -> ok" || fail "save setting: $SAVE"
# Test connection endpoint
CONN=$(curl -s -X POST "$BASE/api/admin/settings/test" -b /tmp/qa_adm.txt)
echo "  connectivity test: $CONN" | tee -a "$RESULTS"
[ "$(jget "$CONN" ".adguardOk")" = "True" ] && pass "connectivity test: adguardOk" || fail "adguard not ok in test"

# ---------- T13: Calendar ----------
log "--- T13 Calendar ---"
CAL=$(curl -s "$BASE/api/admin/calendar" -b /tmp/qa_adm.txt)
[ -n "$(jget "$CAL" ".date")" ] && pass "calendar returns date" || fail "calendar: $CAL"

# ---------- T14: Automation run (crawler path) ----------
log "--- T14 Automation ---"
# This will try to launch a browser; browserless is down, local chromium may fail. Expect graceful handling.
AUTO=$(curl -s --max-time 60 -X POST "$BASE/api/automation/run" -H 'Content-Type: application/json' -b /tmp/qa_kid.txt -d '{}')
echo "  automation run: $(echo "$AUTO" | head -c 200)" | tee -a "$RESULTS"
STATUS=$(jget "$AUTO" ".status")
[ -n "$STATUS" ] && pass "automation run returns a status ($STATUS)" || fail "automation run failed to return"

# ---------- T14b Linked accounts (providers + sync guards) ----------
log "--- T14b Linked accounts ---"
PROV=$(curl -s "$BASE/api/providers" -b /tmp/qa_kid.txt)
PROV_N=$(python3 -c "import json,sys; print(len(json.loads(sys.argv[1]).get('providers',[])))" "$PROV" 2>/dev/null || echo 0)
[ "$PROV_N" -ge 3 ] && pass "providers endpoint lists supported providers ($PROV_N)" || fail "providers endpoint: $PROV"
ZERO_UUID="00000000-0000-0000-0000-000000000000"
NACC=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/accounts/$ZERO_UUID/sync" -b /tmp/qa_kid.txt)
[ "$NACC" = "404" ] && pass "self sync unknown account -> 404" || fail "self sync unknown account got $NACC"
NACC2=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/admin/users/$ZERO_UUID/accounts/$ZERO_UUID/sync" -b /tmp/qa_adm.txt)
[ "$NACC2" = "404" ] && pass "admin sync unknown account -> 404" || fail "admin sync unknown account got $NACC2"

# ---------- T15: History ----------
log "--- T15 History ---"
HIST=$(curl -s "$BASE/api/history" -b /tmp/qa_kid.txt)
[ -n "$(jget "$HIST" ".submissions")" ] && pass "history returns submissions" || fail "history: $HIST"

echo "" | tee -a "$RESULTS"
echo "=== SUMMARY: $PASS pass, $FAIL fail ===" | tee -a "$RESULTS"

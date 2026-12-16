def inventory($key):
  [.[] | select(has($key))] as $pages
  | [$pages[] | .[$key][]] as $items
  | if ($pages | length) == 0 or ($pages | any(.total_count != ($items | length)))
    then error("Incomplete \($key) inventory")
    else $items end;

def successful_history($name):
  map(select(.name == $name)) | sort_by(.run_attempt)
  | if length == 0 or (group_by(.run_attempt) | any(length != 1))
    or any((.run_id | tostring) != $id or .head_sha != $commit
      or (.run_attempt | type != "number" or . < 1 or . > $attempt or . != floor))
    then error("Invalid job history for \($name)")
    elif .[-1].status != "completed" or .[-1].conclusion != "success"
    then error("Latest job did not succeed for \($name)")
    else . end;

inventory("jobs") as $jobs
| ($jobs | successful_history("check / linux-proof")) as $linux
| ($jobs | successful_history("check / macos-proof")) as $macos
| ($jobs | successful_history("check / linux-arm64-proof")) as $linux_arm
| ($jobs | successful_history("check / macos-x64-proof")) as $macos_x64
| inventory("artifacts")
| if (map(.id) | unique | length) != length
    or any(.name != "lean-plugin-clients"
      or (.id | type != "number" or (tostring | test("\\A[1-9][0-9]*\\z") | not))
      or (.workflow_run.id | tostring) != $id or .workflow_run.head_sha != $commit
      or .workflow_run.head_branch != $tag
      or (.digest | type != "string" or (test("\\Asha256:[0-9a-f]{64}\\z") | not)))
  then error("Unexpected release artifact metadata") else . end
| map(
    (.created_at | fromdateiso8601) as $time
    | [$linux[] | select(.status == "completed" and
        (.started_at | strings | fromdateiso8601) <= $time and
        $time <= (.completed_at | strings | fromdateiso8601))] as $matches
    | if ($matches | unique_by(.started_at, .completed_at, .conclusion) | length) != 1
      then error("Ambiguous or untracked Linux upload")
      else . + {attempt: $matches[-1].run_attempt} end)
| if group_by(.attempt) | any(length != 1) then error("Duplicate Linux upload")
  else max_by(.id) end
| if .attempt != $linux[-1].run_attempt or .expired != false
  then error("Missing current successful Linux upload")
  else "id=\(.id)", "digest=\(.digest | ltrimstr("sha256:"))" end

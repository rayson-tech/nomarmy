# Coordinators, and layers above them

nomArmy has one seat for whatever drives it: the General. Claude Code, Codex and Cursor each fill it today. This page is the contract for that seat, so another MCP client can fill it too, and so something above the General can watch and steer without taking the seat.

## Which one are you building?

**A layer above the General** starts a coding session (say, Claude Code) in each repository, watches it, passes messages to it, and brings its questions to a person. The session is the General, so `/feature`, its hooks and the review steps all work as they do in a terminal. **Prefer this** for anything that spans repositories or has to outlive a terminal.

**A new General** connects to nomArmy's MCP server itself and does the planning, reviewing and integrating. It gets the tools and the verification, but not what lives in the coding tool: no `/feature` command, no hooks, and no shell unless it brings one.

## What a General must do

1. **Start nomArmy's server in the repository.** One server serves one repository: `NOMARMY_PROJECT_DIR` if set, else `CLAUDE_PROJECT_DIR`, else the folder it was started in, which must be a git root. For several repositories, run one server each. They share the machine's job slots and records.
2. **Read the server's `instructions`**, sent when the MCP connection opens. They're the working rules, and they change between releases, so don't copy them. For a whole feature, also follow the playbook in [`playbooks/feature.md`](https://github.com/rayson-tech/nomarmy/blob/main/playbooks/feature.md).
3. **Outlive your jobs, or detach them.** A job ends with the server that started it unless `local_worker_start` had `detach: true`. Any later session can read a detached job with `local_worker_status`.
4. **Trust the record, not the report.** A worker's report is a claim. Accept a job only when nomArmy's record says it's complete: verified, and committed by nomArmy.
5. **Review before integrating.** Read the diff (`commit_show` works without a shell). `stakes: high` jobs, and `trust.level: review` or `human`, first need a review from another vendor's model. nomArmy never merges; integration is yours.
6. **Stop at human gates.** A job with `trust.level: human` isn't integrated until a person decides. Show them every reason, and record what they said with `nomarmy trust ack`.
7. **Respect limits.** A job refused for a run's limits, a usage limit or a paused agent is a stop, not a reason to try another vendor.
8. **Say where the run stands.** Call `run_update` with each `phase` (plan, build, review, acceptance, integrate), and with `waiting_for` before you stop to ask something. End with `run_finish`.

## What a layer above must do

- **Watch the feed, don't poll the session.** See below.
- **Bring gates to a person.** It may carry a human gate's reasons to a phone and carry the answer back. It must never decide one, or run `nomarmy trust ack` on its own judgment. nomArmy records who ran the command but can't tell a person from a program, so this rule is yours to keep.
- **Leave dispatch to the General.** Two things dispatching into one run spend its limits twice as fast and review nothing.
- **Never pass on production access**: no deployments, cloud or SSH credentials, or secrets in a message to the General. They'd reach worker briefs.

## The event feed

```bash
nomarmy jobs --events --json                                    # every job and run on this machine
nomarmy jobs --events --json --repo /path/to/repo               # one repository
nomarmy jobs --events --json --run <run-id> --until-finished    # one run, through every wait, until it closes
```

One JSON object per line, each with `at`, `event` and `detail`. Ignore events and fields you don't know; more may be added.

| Event | Means | Also carries |
|---|---|---|
| `running`, `started`, `phase`, `finished` | A job was already running, started, changed phase, or finished | `jobId`, `agent`, `model`, `phase` (the job's) |
| `run` | Where a run stands when you start watching it | `runId`, `repo`, `phase`, `status` |
| `run_phase` | The General moved the run to another phase | `runId`, `repo`, `phase` |
| `gate` | **A job needs a person's decision before it's integrated** | `runId`, `jobId`, `reasons` |
| `gate_decided` | Someone recorded that decision | `runId`, `jobId`, `decision` |
| `waiting` | **The General stopped to ask the operator**; `detail` is what it needs | `runId`, `repo`, `phase` |
| `resumed` | The General carried on | `runId`, `repo`, `phase` |
| `run_finished` | The run closed; `status` is `complete` or `stopped` | `runId`, `repo`, `status` |
| `scope`, `idle`, `done` | About the stream itself: what it covers, or why it ended | |

`gate` and `gate_decided` come from nomArmy's own job records. `run_phase`, `waiting` and `resumed` are what the General says, so a General that never calls `run_update` never sends them. `gate` covers committed jobs that belong to a run.

With `--run` or `--repo`, the stream opens with where each open run stands, including anything already waiting. Watching the whole machine reports only what changes from then on. Without `--until-finished`, the stream ends after 30 minutes with no job running (`--idle-minutes`), so use `--until-finished` to sit through an overnight wait. It ends once the run is closed and its last job has finished. `run_status` gives the same picture once, as `progress` and `gates`.

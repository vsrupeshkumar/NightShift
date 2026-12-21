# runs/

Each real night writes its own folder here, named by the night's date:

| File | What |
|---|---|
| `night-shift.log` | Timestamped human log, one line per thing the crew did, from every crew process of the night |
| `events.jsonl` | The same events as JSON, one per line |
| `effects.jsonl` | When each workflow step's work started, finished, or was handed back after a restart |
| `drills.jsonl` | Every plug the Supervisor pulled, and when the crew came back |
| `receipts/` | One receipt per attempt at an issue |
| `morning-report.md`, `morning-report.html` | The handover |

A night's working state, such as the Omega journal, checkpoints and worktrees, lives in `.nightshift/`, which git
ignores. The keyless demo writes under `.nightshift/demo/` instead, never here.

To record an unattended night of six hours or more:

```bash
npm start -- --preflight --until +6h30m --drill
```

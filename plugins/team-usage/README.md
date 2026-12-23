# team-usage

## Install
```
/plugin install team-usage --marketplace shivam12345-hyphen/Claude-team-usage-monitoring-mod
```
Then restart Claude Code.

## Sign in (once)
```
/team-usage login <username> <password>
```

## Use
- Click the line above the prompt to see everyone's usage.
- The expanded list shows each teammate's current session model.
- Each open session sends its usage when it starts and then once an hour, so numbers and models can be up to an hour old. Run `/team-usage` to refresh yours and reload the team now.
- Change your name: `/team-usage name <your name>`
- Open the full view: `/team-usage`
- Sign out: `/team-usage logout`

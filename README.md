# Claude team usage

## Install
In Claude Code or the Claude desktop app, run:

```
/plugin install team-usage --marketplace shivam12345-hyphen/Claude-team-usage-monitoring-mod
```

Then restart Claude Code.

## Sign in (once)
```
/team-usage login <username> <password>
```

## Use
- A line appears above the prompt. Click it to see everyone's usage.
- Switch between Today, 7 days and 30 days.
- Each open session sends its usage when it starts and then once an hour, so numbers and models can be up to an hour old. Run `/team-usage` to refresh yours and reload the team now.
- Change your name: `/team-usage name <your name>`
- Open the full view: `/team-usage`
- Sign out: `/team-usage logout`

## Server
The server is a Supabase Edge Function (`supabase/functions/team-usage`) with its tables in `supabase/migrations`. Row-level security is on and the public API roles have no access; only the function can read or write.

Set the team login as the function secrets `TEAM_USER` and `TEAM_PASSWORD`, and use a long random password. The function is deployed with JWT verification off because it checks that login itself. `app/` and `lib/` are the previous Vercel server and are no longer used by the plugin.

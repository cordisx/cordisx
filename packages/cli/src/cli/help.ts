export const HELP = `Usage:
  cordisx [app] [profile] [--data shared|host-isolated] [options] [-- host-arguments...]
  cordisx start|status|logs|stop|restart [app] [profile] [options]
  cordisx start --mode cli [codex|claude-code] [-s SERVICE -m MODEL] [-- client-arguments...]
  cordisx app [check|update]
  cordisx skills <install|update> [source] [--client codex|claude-code|both]
  cordisx setup
  cordisx config
  cordisx web [open] [--profile <id>] [--print-url]
  cordisx manager [open|start|status|stop] [--profile <id>] [--print-url]
  cordisx doctor
  cordisx feedback <collect|inspect|export> [options]
  cordisx dev [plugin-path | --config path] [options] [-- host-arguments...]
  cordisx model export [options]
  cordisx codex <command> [options]
  cordisx models services <list|save> [options]
  cordisx cli [options] [-- codex-arguments...]
  cordisx plugin <command> [options]
  cordisx source <command> [options]
  cordisx adapter [status|install|use|pin|unpin|revoke|prune]

Options:
  -M, --mode app|cli|service  start: desktop App, original terminal client, or standalone services
                             service also supports status, logs, stop, and restart
  -s, --service <id>       Select model service (use together with --model)
  -m, --model <id>         Select exact service model for this launch
  --attach                 Attach to an existing loopback CDP endpoint
  --system                 Use the host's system Chromium profile (escape hatch)
  --profile-dir <path>     Override this launch profile's independent Chromium directory
  --executable <path>      Override the host executable
  --debug-port <port>      Override the loopback CDP port
  --online-devtools        Allow the official online DevTools frontend
  --dry-run                Resolve and print the plan without starting the host
  --recover-startup        Replace a legacy start lock after older CordisX starts have exited
  --write-config           Enable plugin saves to an explicit dev --config file
  --work-scope-guard <scope/epoch>  Require the original dev work ledger identity on admission
  dev without a path       Discover .cordisx/config.json (or cordisx.config.json) upwards
  model export --help      Show portable model service export commands
  cli --help               Run the original Codex terminal with a selected model service
  codex --help             Show supplemental chat/provider/defaults commands
  models --help            Show shared model-service commands
  plugin --help            Show plugin management commands
  source --help            Show source management commands
  feedback --help          Show local, privacy-filtered feedback commands
  --create-shortcut        Create/update a macOS launch entry after readiness
  -h, --help               Show this help`

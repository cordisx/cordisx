export const HELP = `Usage:
  cordisx [app] [profile] [--data shared|host-isolated] [options] [-- host-arguments...]
  cordisx start|status|logs|stop|restart [app] [profile] [options]
  cordisx start --mode cli [codex|claude-code|agy|dsh] [-s SERVICE -m MODEL] [-- client-arguments...]
  cordisx start --mode app agy [profile] [--service SERVICE] [--model MODEL]
  cordisx agy provider <get|set|list> [--service SERVICE] [--model MODEL] [--profile <id>] [--json]
  cordisx start --mode app dsh
  cordisx app [check|update]
  cordisx app refresh-shortcut [app] [profile] [--previous] [--json]   Update or restore an existing macOS profile shortcut
  cordisx skills <install|update> [source] [--client codex|claude-code|both]
  cordisx setup
  cordisx config
  cordisx web [open] [--profile <id>] [--print-url]
  cordisx manager [open|start|status|stop] [--profile <id>] [--print-url]
  cordisx doctor
  cordisx feedback <collect|inspect|export> [options]
  cordisx dev [plugin-path | --config path] [options] [-- host-arguments...]
  cordisx model export [options]
  cordisx task <list|get|create|send|steer|interrupt|resume> [options]
  cordisx conversations <status|sections|group-mode|group|move|tag|pin|unpin|pin-project|unpin-project|rename|collapse|expand|collapse-all|expand-all|reorder|reorder-sections|archive|restore|archived|hide|unhide|unhide-all|hide-group|rules> [options]
  cordisx codex <command> [options]
  cordisx models services <list|save> [options]
  cordisx cli [runtime] [options] [-- client-arguments...]
  cordisx plugin <command> [options]
  cordisx source <command> [options]
  cordisx ssh-workspace <list|verify|add|remove> [options]
  cordisx pane-activity <list|tail|summary|recordings|config> [options]
  cordisx pane <open|focus|update|close|list> [options]
  cordisx browser <discover|profiles|sessions|start|stop> [options]
  cordisx device <list|discover-ssh|connect-ssh|enable-capability> [options]
  cordisx adapter [status|install|use|pin|unpin|revoke|prune]

Restart scope (selected App and profile):
  cordisx restart                 Restart the Codex App and its service together
  cordisx restart --mode app      Restart only the App; start a missing service if needed
  cordisx restart --mode service  Restart the service only; keep the App open

Options:
  -M, --mode app|cli|service  start: desktop App, original terminal client, or standalone services
                             restart: app or service only; omit --mode for both in Codex
  -s, --service <id>       Select model service (AGY App does not require --model)
  -m, --model <id>         Select exact service model for this launch
  --attach                 Attach to an existing loopback CDP endpoint
  --system                 Use the host's system Chromium profile (escape hatch)
  --profile-dir <path>     Override this launch profile's independent Chromium directory
  --executable <path>      Override the host executable
  --debug-port <port>      Override the loopback CDP port
  --online-devtools        Allow the official online DevTools frontend
  --dry-run                Preview start without starting the host; not supported for restart or stop
  --recover-startup        Replace a legacy start lock after older CordisX starts have exited
  --thread <id>            Show retained send diagnostics for a conversation with cordisx logs
  --write-config           Enable plugin saves to an explicit dev --config file
  --work-scope-guard <scope/epoch>  Require the original dev work ledger identity on admission
  dev without a path       Discover .cordisx/config.json (or cordisx.config.json) upwards
  model export --help      Show portable model service export commands
  cli --help               Run a native CLI or configure its default runtime
  codex --help             Show supplemental chat/provider/defaults commands
  models --help            Show shared model-service commands
  plugin --help            Show plugin management commands
  source --help            Show source management commands
  feedback --help          Show local, privacy-filtered feedback commands
  pane-activity --help     Inspect user sidebar UI actions, recordings, and storage config
  pane --help              Show AI Conversations right-pane orchestration commands
  conversations --help     Organize Conversations groups/tags/pins and manage sidebar display rules
                           Activity rules (global / per-group):
                             cordisx conversations rules add --global --target activity --match within_days --pattern 7 --action only
                             cordisx conversations rules add --scope custom:<id> --target activity --match older_than_days --pattern 14 --action subgroup
  browser --help           Show CDP browser discovery, session, and sidebar launch commands
  device --help            Show physical & abstract Mesh device discovery/connection commands
  --create-shortcut        Create/update a macOS launch entry after readiness
  -h, --help               Show this help`

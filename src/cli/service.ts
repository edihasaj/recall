import { Command } from "commander";
import {
  defaultServiceLabel,
  getServiceInfo,
  installService,
  startService,
  stopService,
  uninstallService,
} from "../daemon/service.js";

export function registerServiceCommands(program: Command): void {
  // --- daemon ---

  const defaultLabel = defaultServiceLabel();
  const daemonCmd = program
    .command("daemon")
    .description("Manage the local Recall HTTP daemon (launchd on macOS, systemd --user on Linux)");

  daemonCmd
    .command("install")
    .description("Install and start the user service")
    .option("--port <port>", "Daemon port", "7890")
    .option("--data-dir <dir>", "Recall data dir")
    .option("--label <label>", "Service label", defaultLabel)
    .option("--node-path <path>", "Node executable path override")
    .option("--daemon-script <path>", "Daemon script path override")
    .action((opts) => {
      installService({
        label: opts.label,
        port: parseInt(opts.port, 10),
        dataDir: opts.dataDir,
        nodePath: opts.nodePath,
        daemonScript: opts.daemonScript,
      });
      console.log(getServiceInfo(opts.label));
    });

  daemonCmd
    .command("start")
    .description("Start the installed service")
    .option("--label <label>", "Service label", defaultLabel)
    .action((opts) => {
      startService(opts.label);
      console.log(getServiceInfo(opts.label));
    });

  daemonCmd
    .command("stop")
    .description("Stop the service")
    .option("--label <label>", "Service label", defaultLabel)
    .action((opts) => {
      stopService(opts.label);
      console.log(getServiceInfo(opts.label));
    });

  daemonCmd
    .command("restart")
    .description("Restart the service")
    .option("--label <label>", "Service label", defaultLabel)
    .action((opts) => {
      stopService(opts.label);
      startService(opts.label);
      console.log(getServiceInfo(opts.label));
    });

  daemonCmd
    .command("status")
    .description("Show service status")
    .option("--label <label>", "Service label", defaultLabel)
    .action((opts) => {
      console.log(getServiceInfo(opts.label));
    });

  daemonCmd
    .command("uninstall")
    .description("Remove the service")
    .option("--label <label>", "Service label", defaultLabel)
    .action((opts) => {
      uninstallService(opts.label);
      console.log(getServiceInfo(opts.label));
    });

  // --- ui (WebUI dashboard) ---

  const uiCmd = program
    .command("ui")
    .description("Control the Recall WebUI dashboard (browser-based view of memories, graph, sessions)");

  uiCmd
    .command("start", { isDefault: true })
    .description("Start the WebUI and open it in your default browser")
    .option("--port <port>", "WebUI port", "7891")
    .option("--daemon-port <port>", "Daemon port", "7890")
    .option("--no-open", "Do not open the browser automatically")
    .action(async (opts) => {
      const daemonPort = parseInt(opts.daemonPort, 10);
      const webuiPort = parseInt(opts.port, 10);
      try {
        const res = await fetch(`http://localhost:${daemonPort}/webui/start`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ port: webuiPort, open: opts.open !== false }),
        });
        const status = (await res.json()) as { url?: string; running?: boolean; port?: number };
        if (!res.ok || !status.running) {
          console.error(`Failed to start WebUI: ${JSON.stringify(status)}`);
          process.exit(1);
        }
        console.log(`Recall WebUI: ${status.url}`);
        if (opts.open === false) {
          console.log("Open the URL in your browser to view the dashboard.");
        }
      } catch (err) {
        console.error(
          `Could not reach daemon at http://localhost:${daemonPort}. Is it running? Try \`recall daemon start\`.`,
        );
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  uiCmd
    .command("stop")
    .description("Stop the WebUI listener (the browser tab stays open)")
    .option("--daemon-port <port>", "Daemon port", "7890")
    .action(async (opts) => {
      const daemonPort = parseInt(opts.daemonPort, 10);
      try {
        const res = await fetch(`http://localhost:${daemonPort}/webui/stop`, { method: "POST" });
        const status = (await res.json()) as { running: boolean };
        console.log(status.running ? "WebUI still running" : "WebUI stopped");
      } catch (err) {
        console.error(
          `Could not reach daemon at http://localhost:${daemonPort}. Is it running?`,
        );
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  uiCmd
    .command("status")
    .description("Show WebUI status")
    .option("--daemon-port <port>", "Daemon port", "7890")
    .action(async (opts) => {
      const daemonPort = parseInt(opts.daemonPort, 10);
      try {
        const res = await fetch(`http://localhost:${daemonPort}/webui/status`);
        const status = (await res.json()) as {
          running: boolean;
          url: string | null;
          port: number | null;
          client_count: number;
          dist_exists: boolean;
          dist_dir: string | null;
        };
        if (!status.running) {
          console.log("WebUI: stopped");
          if (!status.dist_exists) {
            console.log(`Bundle missing at ${status.dist_dir}. Run \`npm run webui:build\` once.`);
          }
          return;
        }
        console.log(`WebUI: running at ${status.url}`);
        console.log(`Live clients: ${status.client_count}`);
        if (!status.dist_exists) {
          console.log(`Bundle missing at ${status.dist_dir}. UI will render a fallback page.`);
        }
      } catch (err) {
        console.error(
          `Could not reach daemon at http://localhost:${daemonPort}. Is it running?`,
        );
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

}

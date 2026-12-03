/** Builds one client per configured service. Unconfigured services are simply absent. */
import type { Config } from "../config.js";
import { AurralClient } from "./aurral.js";
import { LidarrClient } from "./lidarr.js";
import { OpenWebUIClient } from "./openwebui.js";
import { PlexClient } from "./plex.js";
import { SeerrClient } from "./seerr.js";
import { ArrClient, NavidromeClient, TautulliClient, type HealthCheckable } from "./simple.js";
import { WizarrClient } from "./wizarr.js";
import { BazarrClient } from "./bazarr.js";

export interface Services {
  plex?: PlexClient;
  seerr?: SeerrClient;
  tautulli?: TautulliClient;
  bazarr?: BazarrClient;
  lidarr?: LidarrClient;
  aurral?: AurralClient;
  navidrome?: NavidromeClient;
  wizarr?: WizarrClient;
  radarr?: ArrClient;
  sonarr?: ArrClient;
  openwebui?: OpenWebUIClient;
}

export function buildServices(cfg: Config): Services {
  return {
    plex: cfg.plex && new PlexClient(cfg.plex),
    seerr: cfg.seerr && new SeerrClient(cfg.seerr),
    tautulli: cfg.tautulli && new TautulliClient(cfg.tautulli),
    bazarr: cfg.bazarr && new BazarrClient(cfg.bazarr),
    lidarr: cfg.lidarr && new LidarrClient(cfg.lidarr),
    aurral: cfg.aurral && new AurralClient(cfg.aurral),
    navidrome: cfg.navidrome && new NavidromeClient(cfg.navidrome),
    wizarr: cfg.wizarr && new WizarrClient(cfg.wizarr),
    radarr: cfg.radarr && new ArrClient("Radarr", cfg.radarr),
    sonarr: cfg.sonarr && new ArrClient("Sonarr", cfg.sonarr),
    openwebui: cfg.ai && new OpenWebUIClient(cfg.ai),
  };
}

/** Status-board order. Only configured services appear. */
const ORDER: Array<keyof Services> = ["plex", "seerr", "tautulli", "bazarr", "lidarr", "aurral", "navidrome", "wizarr", "radarr", "sonarr", "openwebui"];

export function healthTargets(services: Services): Array<{ key: string; client: HealthCheckable }> {
  return ORDER.flatMap((key) => {
    const client = services[key];
    return client ? [{ key, client }] : [];
  });
}

export function anyConfigured(services: Services): boolean {
  return healthTargets(services).length > 0;
}

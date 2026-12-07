/// <reference types="vite/client" />

interface ImportMetaEnv {
  /**
   * 'true' resolves every request from the sample fixtures. Anything else (the
   * default) calls the service on the same origin, at /api/ask and /api/health.
   *
   * There is deliberately no variable for an API host or port: a base URL baked
   * into the bundle is a cross-origin request waiting to happen, and the proxy
   * in front of this app is what makes the API same-origin.
   */
  readonly VITE_USE_FIXTURES?: string;
  /** Milliseconds a fixture answer waits. The tests set 0. */
  readonly VITE_FIXTURE_LATENCY?: string;
  /**
   * 'true' shows, under each answer the KAP platform produced, the agents that
   * wrote it and a link to its run in the KAP console. For the team and demos;
   * leave unset for client builds.
   */
  readonly VITE_SHOW_KAP_TRACE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

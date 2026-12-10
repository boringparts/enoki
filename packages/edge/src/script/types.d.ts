export type MetricUnit =
  | "bytes"
  | "bps"
  | "s"
  | "ms"
  | "pct"
  | "count"
  | "celsius"
  | "watts"
  | "volts";

export interface EdgeCollectorContext {
  readonly now: string; // ISO 8601 UTC (`observedAt`)
  readonly meta: {
    readonly observerId: string;
    readonly collectorId: string;
    readonly collectorVersion: string;
    readonly lastRunAt: string | null; // Previous validated collection, or null before the first one.
  };
  readonly config: Readonly<Record<string, unknown>>;

  readonly fs: {
    readText(path: string, opts?: { maxBytes?: number }): Promise<string>;
    readJson<T = unknown>(path: string): Promise<T>;
    exists(path: string): Promise<boolean>;
    stat(
      path: string,
    ): Promise<{ size: number; mtimeMs: number; isDir: boolean }>;
    readDir(path: string): Promise<Array<{ name: string; isDir: boolean }>>;
  };

  readonly net: {
    icmpPing(
      target: string,
      opts?: { count?: number; timeoutMs?: number; payloadBytes?: number },
    ): Promise<{
      sent: number;
      received: number;
      lossPct: number;
      rttAvgMs?: number;
    }>;
    tcpConnect(
      target: string,
      opts?: { timeoutMs?: number; bindInterface?: string },
    ): Promise<{ ok: boolean; rttMs?: number; error?: string }>;
    tlsInspect(
      target: string,
      opts: { serverName: string; timeoutMs?: number },
    ): Promise<{
      ok: boolean;
      rttMs?: number;
      notAfter?: string;
      daysRemaining?: number;
      error?: string;
    }>;
    httpRequest(
      url: string,
      opts?: {
        method?: "GET" | "HEAD";
        headers?: Record<string, string>;
        proxy?: string;
        bindInterface?: string;
        timeoutMs?: number;
        maxBodyBytes?: number;
      },
    ): Promise<{
      status: number;
      rttMs: number;
      headers: Record<string, string>;
      bodyText: string;
    }>;
    dnsLookup(
      name: string,
      opts?: {
        recordType?: "A" | "AAAA" | "TXT" | "CNAME";
        server?: string;
        timeoutMs?: number;
      },
    ): Promise<string[]>;
    unixSocketHttp(
      socketPath: string,
      urlPath: string,
      opts?: { timeoutMs?: number },
    ): Promise<{ status: number; bodyText: string }>;
  };

  exec(
    bin: string,
    args: string[],
    opts?: { timeoutMs?: number; maxOutputBytes?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface CollectorOutput {
  attributes?: Record<string, string | number | boolean | null>;
  metrics?: Array<{
    key: string;
    kind: "gauge" | "counter";
    value: number;
    unit: MetricUnit;
  }>;
  topology?: {
    anchors?: string[];
    globalAddresses?: Array<{
      address: string;
      role: "owned" | "egress";
      interface?: string;
    }>;
    hostAddresses?: Array<{ address: string; interface?: string }>;
    lanInterfaces?: Array<{
      interface: string;
      address: string;
      cidr: string;
      mac?: string;
      bridge?: boolean;
      gatewayIp?: string;
      neighbors?: Array<[ip: string, mac: string]>;
    }>;
    neighbors?: Array<{
      anchors: string[];
      globalAddresses?: string[];
      lanAddresses?: Array<{
        interface: string;
        cidr: string;
        address: string;
        mac?: string;
      }>;
      name?: string;
      contact?: { active: boolean; lastSeenAt?: number };
    }>;
    hostedGuestMacs?: Array<{ mac: string; interface: string }>;
  };
}

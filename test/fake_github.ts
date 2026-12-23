import { vi } from "vitest";

export interface FakeIssue {
  number: number;
  title: string;
  body: string;
  type?: string;
  state: "open" | "closed";
  labels: string[];
  locked?: boolean;
  isPullRequest?: boolean;
  byApp: boolean;
  createdAt: number;
  updatedAt?: number;
  gone?: "deleted" | "transferred" | "missing";
}
export interface FakeComment {
  id: number;
  issue: number;
  body: string;
  byApp: boolean;
  createdAt: number;
}

const repo = "/repos/submersion-app/submersion";

/** The part of GitHub the relay uses, in memory. */
export class FakeGitHub {
  issues: FakeIssue[] = [];
  comments: FakeComment[] = [];
  users = ["octo-cat"];
  similar: number[] = [];
  /** Found only by the wider search, for any of the words. */
  related: number[] = [];
  requests: { method: string; path: string; url: URL; headers: Headers; body: any }[] = [];
  tokensIssued = 0;
  renamed = false;

  /** Answers instead of GitHub when it returns something. */
  before?: (method: string, path: string) => Response | undefined;
  /** Runs before the answer is returned. */
  delay?: (method: string, path: string) => Promise<void>;
  /** Loses the answer of a request that GitHub did carry out. */
  loseAnswerTo?: (method: string, path: string) => boolean;

  constructor() {
    vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) => this.fetch(new Request(input, init)));
  }

  addIssue(issue: Partial<FakeIssue> = {}): FakeIssue {
    const added: FakeIssue = {
      number: 100 + this.issues.length,
      title: "",
      body: "",
      state: "open",
      labels: [],
      byApp: false,
      createdAt: Date.now(),
      ...issue,
    };
    this.issues.push(added);
    return added;
  }

  count(method: string, path: RegExp): number {
    return this.requests.filter((r) => r.method === method && path.test(r.path)).length;
  }

  private async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.host !== "api.github.com") throw new Error(`Unexpected host ${url.host}`);
    const path = url.pathname;
    const text = await request.text();
    this.requests.push({
      method: request.method, path, url, headers: request.headers,
      body: text === "" ? null : JSON.parse(text),
    });
    const early = this.before?.(request.method, path);
    if (early !== undefined) return early;
    const response = this.respond(request.method, path, url, text === "" ? null : JSON.parse(text));
    await this.delay?.(request.method, path);
    if (this.loseAnswerTo?.(request.method, path)) throw new TypeError("connection lost");
    return response;
  }

  private respond(method: string, path: string, url: URL, body: any): Response {
    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(path)) {
      this.tokensIssued++;
      return Response.json(
        { token: `ghs_${this.tokensIssued}`, expires_at: new Date(Date.now() + 3600_000).toISOString() },
        { status: 201 },
      );
    }
    if (this.renamed && path.startsWith(repo)) return new Response("{}", { status: 301 });
    if (path === repo) return Response.json({ full_name: "submersion-app/submersion" });
    if (path === "/search/issues") {
      return Response.json({
        items: (url.searchParams.get("q")!.includes(" OR ") ? this.related : this.similar).map((n) =>
          this.issueJson(this.issue(n)!),
        ),
      });
    }
    const user = /^\/users\/(.+)$/.exec(path)?.[1];
    if (user !== undefined) return new Response("{}", { status: this.users.includes(user) ? 200 : 404 });
    if (path === `${repo}/issues` && method === "POST") {
      const issue = this.addIssue({ ...body, byApp: true });
      return Response.json(this.issueJson(issue), { status: 201 });
    }
    const page = Number(url.searchParams.get("page") ?? "1") - 1;
    const size = Number(url.searchParams.get("per_page") ?? "30");
    const since = Date.parse(url.searchParams.get("since") ?? "1970-01-01T00:00:00Z");
    const slice = <T extends { createdAt: number; updatedAt?: number }>(all: T[]) =>
      all.filter((x) => (x.updatedAt ?? x.createdAt) >= since).slice(page * size, (page + 1) * size);
    if (path === `${repo}/issues`) {
      const creator = url.searchParams.get("creator");
      const found = this.issues
        .filter((i) => !i.gone && (creator === null || (creator === "relay[bot]" && i.byApp)))
        .reverse();
      return Response.json(slice(found).map((i) => this.issueJson(i)));
    }
    const match = /^\/issues\/(\d+)(\/comments)?$/.exec(path.slice(repo.length));
    const issue = match && this.issue(Number(match[1]));
    if (!issue || issue.gone === "missing") return new Response("{}", { status: 404 });
    if (issue.gone === "deleted") return new Response("{}", { status: 410 });
    if (issue.gone === "transferred") {
      return new Response("{}", { status: 301, headers: { location: "https://api.github.com/repositories/1/issues/2" } });
    }
    if (match![2] === undefined) return Response.json(this.issueJson(issue));
    if (method === "POST") {
      const comment = { id: 9000 + this.comments.length, issue: issue.number, body: body.body, byApp: true, createdAt: Date.now() };
      this.comments.push(comment);
      return Response.json(this.commentJson(comment), { status: 201 });
    }
    return Response.json(slice(this.comments.filter((c) => c.issue === issue.number)).map((c) => this.commentJson(c)));
  }

  private issue = (number: number) => this.issues.find((i) => i.number === number);
  private issueJson = (i: FakeIssue) => ({
    number: i.number, title: i.title, body: i.body, state: i.state, locked: i.locked ?? false,
    labels: i.labels.map((name) => ({ name })), created_at: new Date(i.createdAt).toISOString(),
    // Real GitHub leaves this null on issues, also on those an App opened.
    performed_via_github_app: null, user: { login: i.byApp ? "relay[bot]" : "someone" }, ...(i.isPullRequest ? { pull_request: {} } : {}),
  });
  private commentJson = (c: FakeComment) => ({
    id: c.id, body: c.body, created_at: new Date(c.createdAt).toISOString(),
    performed_via_github_app: c.byApp ? { id: 77 } : null, user: { login: c.byApp ? "relay[bot]" : "someone" },
  });
}

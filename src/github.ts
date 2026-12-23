import { block } from "./format";
import { RelayError, type Env } from "./http";

export interface Issue {
  state: "open" | "closed";
  labels: string[];
  /** Whether a report can still be added to it. */
  takesComments: boolean;
}
export interface SimilarIssue {
  number: number;
  title: string;
  url: string;
}
export interface Posted {
  issueNumber: number;
  commentId: number | null;
  state: "open" | "closed";
}

export const reportedLabel = "reported-in-app";
export const blockedLabel = "reporter-blocked";

/** GitHub answered no, so nothing was published. */
export class GitHubRefused extends RelayError {
  constructor(readonly status: number) {
    super("github_unavailable");
  }
}

interface ApiIssue {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  locked: boolean;
  labels: { name: string }[];
  created_at: string;
  pull_request?: object;
  user: { type: string } | null;
}
interface ApiComment {
  id: number;
  body: string | null;
  performed_via_github_app: { id: number } | null;
}

let token: { value: string; renewAt: number } | undefined;

/** Makes the next call sign in again. */
export function forgetToken(): void {
  token = undefined;
}

const pageSize = 100;
const maxPages = 10;

export class GitHub {
  /** Requests made so far. */
  calls = 0;

  constructor(
    private readonly env: Env,
    private readonly maxCalls = Infinity,
  ) {}

  /** Whether the next request would be one too many. */
  get isSpent(): boolean {
    return this.calls >= this.maxCalls;
  }

  async createIssue(title: string, body: string, kind: "bug" | "change"): Promise<number> {
    const type = kind === "bug" ? "Bug" : "Feature";
    const issue = await this.json<ApiIssue>("POST", this.repo("/issues"), {
      title,
      body,
      type,
      labels: [reportedLabel],
    });
    return issue.number;
  }

  /** A comment has no title of its own, so it opens with the report's. */
  async createComment(issue: number, title: string, body: string): Promise<number> {
    const comment = await this.json<ApiComment>("POST", this.repo(`/issues/${issue}/comments`), {
      body: `${block(title)}\n\n${body}`,
    });
    return comment.id;
  }

  async searchOpenIssues(title: string): Promise<SimilarIssue[]> {
    const words = title.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
    const query = words
      .slice(0, 200)
      .split(" ")
      .filter((word) => word !== "" && !["AND", "OR", "NOT"].includes(word))
      .join(" ");
    if (query === "") return [];
    const q = `${query} repo:${this.env.GITHUB_REPOSITORY} is:issue is:open`;
    const path = `/search/issues?${new URLSearchParams({ q, per_page: "5" })}`;
    const { items } = await this.json<{ items: ApiIssue[] }>("GET", path);
    return items.slice(0, 5).map((issue) => ({
      number: issue.number,
      title: issue.title,
      url: publicUrl(this.env, issue.number),
    }));
  }

  /** `gone` for an issue that was deleted or moved to another repository. */
  async getIssue(number: number): Promise<Issue | "gone"> {
    const response = await this.request("GET", this.repo(`/issues/${number}`));
    if (response.ok) {
      const issue = await response.json<ApiIssue>();
      return {
        state: issue.state,
        labels: issue.labels.map((label) => label.name),
        takesComments: issue.state === "open" && !issue.locked && issue.pull_request === undefined,
      };
    }
    if (response.status === 410 || response.status === 301) return "gone";
    // Also what an App without access gets, for every issue there is.
    if (response.status === 404 && (await this.request("GET", this.repo(""))).ok) return "gone";
    throw failure(response.status);
  }

  async userExists(login: string): Promise<boolean> {
    const response = await this.request("GET", `/users/${encodeURIComponent(login)}`);
    if (response.ok) return true;
    if (response.status === 404) return false;
    throw failure(response.status);
  }

  /**
   * Looks for a report the relay may have posted since [since]: as a comment
   * on [commentedIssue], or as an issue when that is null. Reads the lists,
   * because the search index lags behind them.
   */
  async findByReference(
    reference: string,
    since: number,
    commentedIssue: number | null,
  ): Promise<Posted | null> {
    if (commentedIssue !== null) return this.findComment(reference, since, commentedIssue);
    const query = {
      labels: reportedLabel,
      state: "all",
      sort: "created",
      direction: "desc",
    };
    const issue = await this.findInPages<ApiIssue>(
      this.repo("/issues"),
      since,
      query,
      // GitHub names the App on comments but not on issues.
      (issue) => issue.user?.type === "Bot" && issue.body?.includes(reference) === true,
    );
    return issue && { issueNumber: issue.number, commentId: null, state: issue.state };
  }

  private async findComment(
    reference: string,
    since: number,
    number: number,
  ): Promise<Posted | null> {
    const issue = await this.getIssue(number);
    if (issue === "gone") return null;
    const comment = await this.findInPages<ApiComment>(
      this.repo(`/issues/${number}/comments`),
      since,
      {},
      (comment) =>
        comment.performed_via_github_app?.id === Number(this.env.GITHUB_APP_ID) &&
        comment.body?.includes(reference) === true,
    );
    return comment && { issueNumber: number, commentId: comment.id, state: issue.state };
  }

  private async findInPages<T>(
    path: string,
    since: number,
    query: Record<string, string>,
    matches: (item: T) => boolean,
  ): Promise<T | null> {
    for (let page = 1; page <= maxPages; page++) {
      const search = new URLSearchParams({
        ...query,
        since: new Date(since * 1000).toISOString(),
        per_page: String(pageSize),
        page: String(page),
      });
      const items = await this.json<T[]>("GET", `${path}?${search}`);
      const found = items.find(matches);
      if (found !== undefined) return found;
      if (items.length < pageSize) return null;
    }
    // Not having looked everywhere is not the same as not finding it.
    throw new RelayError("github_unavailable");
  }

  private repo = (path: string) => `/repos/${this.env.GITHUB_REPOSITORY}${path}`;

  private async json<T>(method: string, path: string, body?: object): Promise<T> {
    const response = await this.request(method, path, body);
    if (!response.ok) throw failure(response.status);
    try {
      return await response.json<T>();
    } catch {
      throw new RelayError("github_unavailable");
    }
  }

  private async request(method: string, path: string, body?: object): Promise<Response> {
    let authorization: string;
    try {
      authorization = `Bearer ${await this.installationToken()}`;
    } catch (error) {
      if (error instanceof RelayError) throw new GitHubRefused(401);
      throw error;
    }
    const response = await this.fetch(method, path, authorization, body);
    if (response.status === 401) forgetToken();
    return response;
  }

  private async installationToken(): Promise<string> {
    if (token !== undefined && Date.now() < token.renewAt) return token.value;
    const response = await this.fetch(
      "POST",
      `/app/installations/${this.env.GITHUB_INSTALLATION_ID}/access_tokens`,
      `Bearer ${await appJwt(this.env)}`,
    );
    if (!response.ok) throw failure(response.status);
    const answer = await response.json<{ token: string; expires_at: string }>();
    token = { value: answer.token, renewAt: Date.parse(answer.expires_at) - 5 * 60_000 };
    return token.value;
  }

  private async fetch(
    method: string,
    path: string,
    authorization: string,
    body?: object,
  ): Promise<Response> {
    if (this.isSpent) throw new RelayError("github_unavailable");
    this.calls++;
    try {
      return await fetch(`https://api.github.com${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "submersion-report-relay",
          authorization,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // Following one would read an issue of another repository.
        redirect: "manual",
        // Well inside the minute after which a retry looks for the report.
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new RelayError("github_unavailable");
    }
  }
}

export function publicUrl(env: Env, issue: number, commentId: number | null = null): string {
  const url = `https://github.com/${env.GITHUB_REPOSITORY}/issues/${issue}`;
  return commentId === null ? url : `${url}#issuecomment-${commentId}`;
}

function failure(status: number): RelayError {
  // The path is left out: it can hold a user name.
  console.error("GitHub answered", status);
  return status < 500 ? new GitHubRefused(status) : new RelayError("github_unavailable");
}

async function appJwt(env: Env): Promise<string> {
  const pem = env.GITHUB_APP_KEY.replace(/-----[^-]+-----|\s/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(atob(pem), (char) => char.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const time = Math.floor(Date.now() / 1000);
  const encode = (part: object) => base64Url(new TextEncoder().encode(JSON.stringify(part)));
  // GitHub allows ten minutes; a minute of it covers clocks that differ.
  const claims = { iss: env.GITHUB_APP_ID, iat: time - 60, exp: time + 540 };
  const signed = `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signed),
  );
  return `${signed}.${base64Url(new Uint8Array(signature))}`;
}

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

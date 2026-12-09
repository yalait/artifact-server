import {afterEach, beforeEach, describe, expect, test} from "vitest";
import {z} from "zod";

import {
  createTestInstallation,
  issueLocalBrowserLogin,
  removeTestInstallation,
  type RunningTestServer,
  startTestServer,
  type TestInstallation,
} from "../support/runtime-harness.js";

const projectSchema = z.object({
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  id: z.string(),
  name: z.string(),
  visibility: z.enum(["open", "private"]),
});
const projectResponseSchema = z.object({project: projectSchema});
const memberListSchema = z.object({
  members: z.array(z.object({
    createdAt: z.string(),
    memberId: z.string(),
    projectId: z.string(),
    role: z.enum(["viewer", "editor", "manager"]),
  })),
});
const issuedHumanKeySchema = z.object({
  apiKey: z.object({id: z.string()}),
  token: z.string().startsWith("as_key_"),
});

interface ApplicationCookies {
  readonly csrf: string;
  readonly header: string;
}

describe("private project access", () => {
  let installation: TestInstallation;
  let server: RunningTestServer;
  let cookies: ApplicationCookies;

  beforeEach(async () => {
    installation = await createTestInstallation();
    server = await startTestServer(installation);
    const localBrowserToken = await issueLocalBrowserLogin(server, installation);
    const login = await fetch(
      `${server.baseUrl}/auth/local?token=${localBrowserToken}`,
      {redirect: "manual"},
    );
    expect(login.status).toBe(303);
    cookies = applicationCookies(login.headers.getSetCookie());
  });

  afterEach(async () => {
    await server.stop();
    await removeTestInstallation(installation);
  });

  test("PRJ-010-B PRJ-011-B: private projects keep an explicit member list and stay visible to administrators", async () => {
    const project = await createPrivateProject("Report access");
    expect(project.visibility).toBe("private");

    const administratorView = await fetch(
      `${server.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}`,
      {headers: bearer(installation.apiToken)},
    );
    expect(administratorView.status).toBe(200);
    expect(projectResponseSchema.parse(await administratorView.json()).project.visibility)
      .toBe("private");

    const member = await createMember("Reader", "reader@example.test");
    const added = await fetch(
      `${server.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}/members`,
      {
        body: JSON.stringify({memberId: member.id, role: "editor"}),
        headers: browserMutationHeaders(server.baseUrl, cookies),
        method: "POST",
      },
    );
    expect(added.status).toBe(201);

    const listed = await fetch(
      `${server.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}/members`,
      {headers: browserCookies(cookies)},
    );
    expect(listed.status).toBe(200);
    expect(memberListSchema.parse(await listed.json()).members).toEqual([
      expect.objectContaining({memberId: member.id, projectId: project.id, role: "editor"}),
    ]);
  });

  test("PRJ-010-F PRJ-011-F: non-members and non-managers cannot read or manage a private project", async () => {
    const project = await createPrivateProject("Hidden draft");
    const outsider = await createMember("Outsider", "outsider@example.test");
    const outsiderKey = await issueMemberKey(outsider.id, "Outsider key");

    const denied = await fetch(
      `${server.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}`,
      {headers: bearer(outsiderKey)},
    );
    expect(denied.status).toBe(404);

    const hiddenFromList = await fetch(`${server.baseUrl}/api/v1/projects`, {
      headers: bearer(outsiderKey),
    });
    expect(hiddenFromList.status).toBe(200);
    const visible = z.object({projects: z.array(projectSchema)})
      .parse(await hiddenFromList.json()).projects;
    expect(visible.map((candidate) => candidate.id)).not.toContain(project.id);

    const granted = await fetch(
      `${server.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}/members`,
      {
        body: JSON.stringify({memberId: outsider.id, role: "viewer"}),
        headers: browserMutationHeaders(server.baseUrl, cookies),
        method: "POST",
      },
    );
    expect(granted.status).toBe(201);

    const nowVisible = await fetch(
      `${server.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}`,
      {headers: bearer(outsiderKey)},
    );
    expect(nowVisible.status).toBe(200);

    const viewerCannotListMembers = await fetch(
      `${server.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}/members`,
      {headers: bearer(outsiderKey)},
    );
    expect(viewerCannotListMembers.status).toBe(404);

    const removed = await fetch(
      `${server.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}` +
        `/members/${encodeURIComponent(outsider.id)}`,
      {headers: browserMutationHeaders(server.baseUrl, cookies), method: "DELETE"},
    );
    expect(removed.status).toBe(204);

    const deniedAgain = await fetch(
      `${server.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}`,
      {headers: bearer(outsiderKey)},
    );
    expect(deniedAgain.status).toBe(404);
  });

  async function createPrivateProject(name: string): Promise<z.infer<typeof projectSchema>> {
    const created = await fetch(`${server.baseUrl}/api/v1/projects`, {
      body: JSON.stringify({name}),
      headers: bearerJson(installation.apiToken),
      method: "POST",
    });
    expect(created.status).toBe(201);
    const project = projectResponseSchema.parse(await created.json()).project;
    const privatized = await fetch(
      `${server.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}`,
      {
        body: JSON.stringify({visibility: "private"}),
        headers: bearerJson(installation.apiToken),
        method: "PATCH",
      },
    );
    expect(privatized.status).toBe(200);
    return projectResponseSchema.parse(await privatized.json()).project;
  }

  async function createMember(
    displayName: string,
    email: string,
  ): Promise<{id: string}> {
    const response = await fetch(`${server.baseUrl}/api/v1/members`, {
      body: JSON.stringify({displayName, email, role: "member"}),
      headers: browserMutationHeaders(server.baseUrl, cookies),
      method: "POST",
    });
    expect(response.status).toBe(201);
    return z.object({member: z.object({id: z.string()})})
      .parse(await response.json()).member;
  }

  async function issueMemberKey(memberId: string, name: string): Promise<string> {
    const response = await fetch(`${server.baseUrl}/api/v1/api-keys`, {
      body: JSON.stringify({
        capabilities: ["artifact:read"],
        expiresAt: "2099-01-01T00:00:00.000Z",
        memberId,
        name,
      }),
      headers: browserMutationHeaders(server.baseUrl, cookies),
      method: "POST",
    });
    expect(response.status).toBe(201);
    return issuedHumanKeySchema.parse(await response.json()).token;
  }
});

function bearer(token: string): Headers {
  return new Headers({Authorization: `Bearer ${token}`});
}

function bearerJson(token: string): Headers {
  return new Headers({
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  });
}

function browserCookies(cookies: ApplicationCookies): Headers {
  return new Headers({Cookie: cookies.header});
}

function browserMutationHeaders(
  origin: string,
  cookies: ApplicationCookies,
): Headers {
  return new Headers({
    "Content-Type": "application/json",
    Cookie: cookies.header,
    Origin: origin,
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    "X-CSRF-Token": cookies.csrf,
  });
}

function applicationCookies(setCookieHeaders: readonly string[]): ApplicationCookies {
  const session = setCookieHeaders.find((value) => value.startsWith("artifact_session="));
  const csrf = setCookieHeaders.find((value) => value.startsWith("artifact_csrf="));
  if (session === undefined || csrf === undefined) {
    throw new Error("The login response did not issue both application cookies.");
  }
  const sessionPair = session.split(";", 1)[0];
  const csrfPair = csrf.split(";", 1)[0];
  if (sessionPair === undefined || csrfPair === undefined) {
    throw new Error("The login response issued a malformed application cookie.");
  }
  return {
    csrf: csrfPair.slice(csrfPair.indexOf("=") + 1),
    header: `${sessionPair}; ${csrfPair}`,
  };
}

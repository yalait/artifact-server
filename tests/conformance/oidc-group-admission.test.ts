import {describe, expect, test} from "vitest";

import {parseOidcAdmissionPolicy} from "../../src/identity/oidc-admission-policy.js";

const issuer = "https://idp.example.test/dex";

describe("OIDC group admission policy", () => {
  test("AUTH-029: groups restrict admission and grant the administrator role", () => {
    const policy = parseOidcAdmissionPolicy(
      issuer,
      undefined,
      undefined,
      "dna-users, dna-admins",
      "dna-admins",
    );
    expect(policy).toEqual({
      administratorGroups: ["dna-admins"],
      allowedEmailDomains: [],
      provider: `oidc:${issuer}`,
      requiredGroups: ["dna-users", "dna-admins"],
    });
  });

  test("AUTH-029: an empty group list keeps today's domain behaviour", () => {
    const policy = parseOidcAdmissionPolicy(
      issuer,
      "true",
      "lamoda.ru",
      "",
      " ",
    );
    expect(policy).toEqual({
      administratorGroups: [],
      allowedEmailDomains: ["lamoda.ru"],
      provider: `oidc:${issuer}`,
      requiredGroups: [],
    });
  });

  test("AUTH-029: no admission settings leave the policy disabled", () => {
    expect(parseOidcAdmissionPolicy(issuer, "false", undefined, undefined, undefined))
      .toBeNull();
  });
});

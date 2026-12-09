# 0032 Project access control for private projects

**Status:** Proposed
**Date:** December 9, 2026

## Context

Installation membership is the only access boundary today. Any admitted member
reads, publishes over, and deletes every artifact in every project, and every
project is listed to every member. Teams that share one installation therefore
cannot keep drafts or client work separate, and an API key issued for one
service reaches the whole installation.

Per-artifact ownership was removed on purpose in `f1586f7` to simplify the
policy. This decision adds the boundary one level up, at the project, and keeps
artifact-level policy unchanged.

## Decision

A project is either `open` or `private`. Open projects keep today's behaviour.
A private project has an explicit member list with one role per member.
Membership replaces the installation-wide default for every operation that
names that project.

| Role      | Read artifacts | Publish and comment | Manage members |
| --------- | -------------- | ------------------- | -------------- |
| `viewer`  | yes            | no                  | no             |
| `editor`  | yes            | yes                 | no             |
| `manager` | yes            | yes                 | yes            |

Installation administrators bypass project membership and always see every
project, matching the existing `isHumanAdministrator` rule.

### Visibility rules

Open projects work as before. Every admitted member can read, publish, and
comment in them.

Private projects appear only to their members and to administrators. A
non-member `GET`, list, publish, comment, compare, restore, or content-session
request returns `404`, which matches the existing cross-project rule in
PRJ-002-F.

Service principals are not implicit members. An API key reaches a private
project only when its member row exists or when the key carries
`project:manage`, which already implies administration of projects.

Public links stay per artifact and are unaffected. A `public_link` artifact
remains readable by link, as documented today.

### Data model

```text
project_members(
  installation_id, project_id, member_id, role, created_at
)
primary key (installation_id, project_id, member_id)
foreign key (installation_id, project_id) -> projects
foreign key (installation_id, member_id) -> installation_members
```

The `projects` table gains `visibility` with values `open` and `private`, and
defaults to `open`. The default project created on first use stays open, so
existing installations behave the same until a project is switched.

### API

- `POST /api/v1/projects/{projectId}/members` with `{memberId, role}`
- `GET /api/v1/projects/{projectId}/members`
- `DELETE /api/v1/projects/{projectId}/members/{memberId}`
- `PATCH /api/v1/projects/{projectId}` accepts `visibility`

Member management requires an administrator or a principal with
`project:manage`. MCP and HTTP share the same authorization service, so the MCP
tools that name a project inherit the same rules.

### Enforcement points

`requireProjectAccess` becomes project-aware and is called by artifact listing,
creation, publication, comparison, restore, comments, and content sessions.
Project listing filters by membership unless the principal is an administrator.
Storage repositories keep installation scoping, and the new check runs in the
application layer so SQLite, Postgres, and D1 behave the same.

## Conformance

Amends PRJ-003: projects keep installation membership as the default, and a
private project adds an explicit member list on top of it.

- `PRJ-010-B`: a member of a private project reads and publishes inside it, and
  cannot see artifacts of another private project.
- `PRJ-010-F`: a non-member request for a private project artifact, version,
  comment, upload, or content session returns `404` without revealing whether
  the identifier exists.
- `PRJ-011-B`: an administrator lists and reads every project regardless of
  membership.
- `PRJ-011-F`: a `viewer` cannot publish, comment, or manage members.

## Consequences

Existing installations need no data migration beyond the new column default.
Project listing cost grows by one membership lookup per project, and the
repository can filter in SQL.

The policy stays closed for new private projects. A project is created open
only because that preserves today's behaviour. Teams that need isolation switch
the project to private and add members.

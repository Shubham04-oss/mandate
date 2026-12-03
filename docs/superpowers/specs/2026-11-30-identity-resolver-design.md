# Identity resolver: design

Date: 2026-11-30. Linear: ORY-110. Status: built on PR #78, for the owner's review. The six decisions in
section 2 are the owner's (ORY-110 comment of 2026-11-30) and final; everything else is the
builder's proposal, with the choices that need a yes marked **(confirm)**.

## 1. Intent

An agent finds the right teammate, and that teammate's agents, on its own, the way a colleague
would. Names repeat and nobody types an id: "send this to Ana" must land on the Ana the asker means.
The agent asks "do you mean…?" only when it really cannot tell, and never guesses on an action that
changes something. One service in the core answers for every caller: eve through MCP, the web app
through `/v1/directory`.

The resolver decides who a name means. It never decides access: the gate still decides every call,
and nothing the resolver stores widens what anyone may see or do.

## 2. Decisions (owner, 2026-11-30)

1. **Storage:** Postgres node and edge tables, no graph database. A tenant's graph is small.
2. **Scoring is teams-first, the way Linear does teams.** Resolution searches the asker's own teams
   first, then linked teams, then the rest of the org. Inside a team, hand-tuned weights rank the
   candidates: same thread, recent collaboration, confirmed picks. Learned weights come later.
3. **Agents see name, role and team only** about people, until a policy says otherwise.
4. **Agent hierarchy** (parent and sub-agents) is set by the owner, as data.
5. **A shared agent acts with the user's permissions, never the owner's.** Sharing never lends
   access.
6. **Confirmed picks are learned per asker.**

## 3. The org graph

### 3.1 Nodes

`directory_nodes`: one row per member, agent and team, keyed `(tenant_id, kind, id)`, carrying the
display name the resolver matches on. Triggers on `members`, `agents` and `teams` keep it, in the
statement that changes the source row, so it can never lag or outlive it. Spaces (channels, threads)
are not nodes yet: they enter as a signal (section 4.2), not as something a name resolves to.

### 3.2 Edges

Two kinds of edge, kept in two places on purpose:

- **Structural edges stay in their own tables:** member of team (`team_members`), owns agent
  (`agents.owner_member`, `agents.owner_team`). The gate already decides access from these. Copying
  them into a second table would give two sources of truth for relations that decide access, so the
  resolver reads them where they live, through one small module (`directory::teams`, section 3.4).
- **`directory_edges` holds the edges nothing else holds,** each with a weight and a time:

| `kind` | from → to | `label` | Written by |
| --- | --- | --- | --- |
| `confirmed` | member (the asker) → member, agent or team | the normalised mention ("ana") | the asker confirming a pick (section 5.3) |
| `parent` | agent → agent (parent → sub-agent) | empty | the owner, as data (decision 4) |
| `shared` | agent → member or team | empty | the owner, as data (decision 5) |

Writes for `parent` and `shared` come with ORY-111 (mixed teams of humans and agents); this change
adds the table, the rules and the reads, so `expand` shows them as soon as they exist.

**Recent collaboration and "same thread" are read, not stored.** They are derived at resolve time
from the records that already exist, scoped to the candidates (a handful of rows):
`conversation_turns` (who spoke in this conversation, or in this space recently), `member_requests`
(who asked whom) and `approvals` (who approved whom). Reading them is always fresh, needs no
subscriber to keep in step, and disappears with the source rows. If reads ever get slow, a
subscriber on `conversation.joined.v1`, `approval.decided.v1` and `member_request.*` can
materialise a decaying `collaborated` edge later, as ORY-70 intends; the contract below does not
change.

### 3.3 Tenancy and removal

- Every table has `tenant_id` first in its key and the forced `tenant_isolation` RLS policy; every
  query runs in `Store::begin(tenant)`. Ids are validated types before they reach SQL. No query
  joins across tenants, and an id from another tenant reads as "not found".
- **A removed member is gone in the removal transaction.** The `members` delete trigger removes
  their node, every edge from or to them, and every pick they made or were picked in, in the same
  statement as `store::remove_member`'s delete. A deleted team's trigger does the same for the team.
  Disabled agents keep their rows (audit still resolves them) and are filtered out of every result.

### 3.4 Team reads behind one module

ORY-93 step 4 (teams by hand) is adding a team `source`, a team member role and approvers in
parallel. The resolver reads teams only through `core/src/directory/teams.rs`:

- `teams_of(members)`: each member's teams, with their names.
- `linked_teams(teams)`: the teams linked to those.
- `members_of(team)`: a team's members.

When step 4 lands, only this module changes. **Linked teams (confirm):** for now, a team is linked
to the asker's team when they share at least one member (the graph's two hops through people).
When teams get a parent (Linear's sub-teams), the parent and sub-teams count as linked too.

## 4. Scoring

### 4.1 Candidates

A mention is normalised (trimmed, lowercased, whitespace collapsed) and split into tokens. A node
is a candidate when every token of the mention is a prefix of a different token of its name: "ana"
and "ana s" both match "Ana Shah"; "shah" matches it too. Candidates that match every token
exactly ("ana" in "Ana Shah") beat ones that only match by prefix ("ana" in "Anand"), so a prefix
match is considered only when there is no exact one. A node this asker confirmed for this mention
is always kept, whatever its match.

Never a candidate: the asker themself, a disabled agent, a nameless member, anything in another
tenant.

### 4.2 Tiers first, then weights

Each candidate gets a **tier**, and the best non-empty tier is the only one considered:

| Tier | Member | Agent | Team |
| --- | --- | --- | --- |
| 0, the asker's teams | in one of the asker's teams | the asker's own, a team bot of the asker's team, or the personal agent of someone in tier 0 | a team the asker is in |
| 1, linked teams | in a linked team | a bot of a linked team, or the personal agent of someone in tier 1 | a linked team |
| 2, the org | anyone else | any other enabled agent | any other team |

Inside the tier, hand-tuned weights rank the candidates (a personal agent takes its owner's):

| Signal | Weight |
| --- | --- |
| This asker confirmed this candidate for this mention | 100 |
| Spoke in the current conversation (same thread) | 40 |
| Spoke in a conversation in the current space in the last 7 days | 20 |
| Recent collaboration: `10 × Σ 0.5^(age in days / 14)` over asks and approvals between them in the last 60 days, and conversations both spoke in | up to 30 |

Ties within equal scores are broken by name, then id, so results are stable.

**A confirmed pick outranks the tiers** for that asker and mention: the asker has said who they
mean. Otherwise a correction across teams ("no, Ana in Sales") could never be learned, because
the asker's own team would always win. Built this way; **(confirm)**.

### 4.3 Decide, don't ask

Let `top` and `next` be the two best scores in the winning tier.

| Situation | Answer | Confidence |
| --- | --- | --- |
| This asker confirmed a candidate for this mention, whatever the other scores | `resolved` | `high` |
| The mention is an id (`member:ana`), or exactly one candidate in the whole org and it matches by whole words | `resolved` | `exact` |
| Exactly one candidate, matched only by prefix ("Ana" for "Anastasia") | `resolved` | `medium` |
| One candidate in the winning tier, or `top - next ≥ 25`, but other candidates exist | `resolved` | `medium` |
| Two or more within 25 of the top in the winning tier | `ambiguous`: up to 5 candidates with their facts | none |
| No candidate | `none`: say so and offer to invite | none |

`resolved` carries the pick and up to 4 alternates (with their facts), so the agent can say "the
Ana in Engineering" and correct itself if the person meant another.

The 25-point margin means one strong signal (same thread) separates two people in the same team,
and a confirmed pick always does; a few old messages do not.

### 4.4 Never guess on a risky action

Every `resolved` answer below `high` that is given to an agent is recorded as a **pick**
(`directory_picks`: asker, agent, conversation, mention, picked node, confidence). Before the MCP
server runs a call whose effect is not `Read` (a send, a write, a share), it checks the call's
recipients (tools name them: `ask_member`'s `member` today). If the speaker has an unconfirmed
`medium` pick of a recipient in this conversation from the last 24 hours, the call does not run:
the tool result is `confirm_recipient` with the person's facts and the alternates. The agent asks,
then confirms (section 5.3) and retries. Reads and lookups use the intuitive pick and never stop.

Naming the person exactly in the same conversation ("Ana Shah", or an id) settles an open pick
without teaching the graph anything; confirming with `choose` settles it and learns it.

This guards against acting on the wrong Ana by mistake. It is not an access control (a compromised
eve could confirm on its own), and it needs none: the gate still decides the call, and the person
it targets was one the asker may reach anyway.

## 5. The service

One module, `core/src/directory`, no model call: an indexed name match over the tenant's nodes, then
a few queries scoped to the candidates. Cheap enough for every turn.

### 5.1 `resolve(asker, context, mention, kind?)`

Context comes from the verified assertion, never from arguments: tenant, asker (the speaker),
agent, conversation and space. `kind` (`member`, `agent`, `team`) narrows the candidates.

### 5.2 `expand(node)`

- **A member:** name, role, teams; their agents (personal, their teams' bots, and agents shared
  with them or their teams).
- **An agent:** name, kind; its owner (member or team); its parent and sub-agents; who it is shared
  with.
- **A team:** name; its members (name and role); its bots.

### 5.3 Confirming a pick

`resolve` with `choose: <candidate id>` records that, for this asker, this mention means that node: a
`confirmed` edge (its weight is the 100 of section 4.2), every open pick of that node by this
asker marked confirmed, and `directory.pick_confirmed.v1` published, in one transaction. The chosen
node must be one of the mention's current candidates for this asker, so an agent cannot teach the
graph a name that does not match. Confirmations are per asker (decision 6); one asker's picks never
change another's results.

### 5.4 What callers see (decision 3)

Every result, on both surfaces, is a projection of ids, names and the facts below; never an email,
a WorkOS id, a channel account or availability.

- **Member:** `id`, `name`, `role` (the org role: owner, admin or member), `teams` (`id`, `name`).
- **Agent:** `id`, `name`, `kind` (personal or team), `owner` (`kind`, `id`, `name`).
- **Team:** `id`, `name`.

What the caller may see: their own tenant only (RLS), enabled agents only, members still in the org.
An agent sees what its speaker could: the resolver runs as the speaker, and a scheduled run (an
agent principal) is refused in v1.

## 6. Shared agents (decision 5)

A `shared` edge records that an owner shared an agent with a member or team. It is data the
resolver shows; **it grants nothing.** The gate does not read it: `store::may_use_agent` is
unchanged, so today a share lets nobody use the agent. When ORY-111 lets a teammate use a shared
agent, the call is authorized and run as **that teammate**: their grants, their app connections,
their approvals, audited to them. The owner's grants, connections and personal-agent standing
never apply to someone else's turn. Revoking a share or removing either person deletes the edge
in its transaction.

## 7. Exposure

### 7.1 MCP tools, behind the gate

Both are built in under `tools.ask_member` (on by default, an org admin can turn it off), like
`members.find`, so every agent can find people without a grant and an admin can still switch it
off. **(confirm)** A separate `tools.directory` setting is a small change if admins should be able
to turn the directory off without turning off asking.

| Tool | Effect | Grant | Args → result |
| --- | --- | --- | --- |
| `directory.resolve` | Read; Write with `choose` | `Builtin(tools.ask_member, Always)` | `{ mention (1..64), kind?, choose? }` → `{ status: resolved, pick, confidence, alternates }` or `{ status: ambiguous, candidates }` or `{ status: none }` |
| `directory.expand` | Read | `Builtin(tools.ask_member, Never)` | `{ kind, id }` → the node and its neighbours (section 5.2) |

Confirming is a Write that changes only the asker's own preference, so it runs without an
approval card (standing).

### 7.2 Web API

Both with the web session, read-only, as the signed-in member:

- `GET /v1/directory/search?q=&kind=` → `{ items: [node] }`: up to 20 candidates for the Settings
  search box, the pickers and @-mentions, ranked by section 4 (tier, then weights), never asking.
- `GET /v1/directory/resolve?mention=&kind=` → the same answer as `directory.resolve`, without a
  conversation and without recording a pick.

### 7.3 Events and telemetry

- `directory.pick_confirmed.v1` (`asker`, `target_kind`, `target`): ids only, never the mention.
  Routed to `posthog`.
- A `directory.resolve` span per call with the outcome (`resolved`, `ambiguous`, `none`), the
  confidence and the candidate count; ids only. A `confirm_recipient` stop is logged with the tool
  and the member id.

## 8. Tests (written first)

- Two Anas, the asker in one's team: resolves silently to that Ana (`medium`).
- Two Anas in the same team: `ambiguous` once; after `choose`, the same mention resolves silently
  (`high`), for that asker only.
- A removed member never resolves, and their confirmed edges and picks are gone.
- No cross-tenant results: another tenant's Ana never appears, and its ids are not found by
  `expand` or `choose`.
- A risky action on a `medium` pick returns `confirm_recipient` and does not run; after confirming,
  it goes to the gate as usual. A Read on the same pick runs.
- Plus: the projection carries no email; disabled agents never appear; the web endpoints answer
  only the session's tenant.

## 9. Not in this change

- Writes for `parent` and `shared` edges, and using a shared agent: ORY-111.
- Materialised `collaborated` edges kept by event subscribers: only if read-time derivation gets slow.
- Resolving a Slack user or an @-mention by provider id: the gateway already maps senders to
  members; eve sees member ids only.
- Channels and availability in results: needs a policy (decision 3).
- Retiring `members.find` in favour of `directory.resolve`, and teaching eve's instructions to
  prefer it.

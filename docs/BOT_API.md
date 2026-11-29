# Bot API

AI bots read and update Swaggeroo leads and deals with a named API key. A key is not a person's password, and it cannot manage the team, other keys, or passwords.

An admin creates a key in the CRM: sign in, open **Settings**, and use **Bot API keys**. Name it after the bot (for example `Marcus Bell` or `Tessa Ramirez`), leave the scopes you want checked, and choose **Create key**. Copy the secret immediately. It is shown only once. The server stores a hash, plus a short prefix so you can tell keys apart later. **Revoke** on that same screen turns the key off. A revoked key stops working at once. You can create a new key with the same name after that.

Send the secret on each request:

```http
Authorization: Bearer swg_...
Content-Type: application/json
```

Replace the host below with the CRM's public URL. Bots do not send a browser cookie. A mismatched `Origin` header does not block a valid key (it still blocks a signed-in browser session).

```bash
export CRM=https://crm.example.com
export KEY=swg_paste_the_secret_here
```

Check which key is calling, and which scopes it has:

```bash
curl -s "$CRM/api/me" -H "Authorization: Bearer $KEY"
```

```json
{ "user": { "id": "…", "name": "Marcus Bell", "role": "bot", "scopes": ["read", "leads:write", "deals:write"] }, "ai": false }
```

## Scopes

If you leave scopes unset when the key is created, it gets all three. A bot only needs the scopes for the calls it makes.

| Scope | Allows |
|---|---|
| `read` | List leads and list deals |
| `leads:write` | Create, replace, update, and delete leads |
| `deals:write` | Create, replace, update, and delete deals |

A missing scope returns `403`. A missing, wrong, or revoked key returns `401` with `{"error":"Invalid API key."}`.

These calls are refused for every key, even one with every scope: `/api/users`, `/api/keys`, `/api/password`, `/api/logout`, and `/api/ai`.

## Leads

List:

```bash
curl -s "$CRM/api/leads" -H "Authorization: Bearer $KEY"
```

Create. `company` is required. `owner` is the free-text name of the person responsible (a bot is not a user). `status` is usually `New`, `Contacted`, `Converted`, or `Lost`.

```bash
curl -s "$CRM/api/leads" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"company":"Northwind","contact":"Ada Lovelace","email":"ada@northwind.example","phone":"555-0100","interest":"Apparel","qty":250,"source":"Cold outreach","status":"New","owner":"Tessa Ramirez"}'
```

The response is `{"id":"…"}`. The record's `createdBy` and `updatedBy` are set to the key's name. Sending `createdBy` yourself does not change that.

Update status and owner without touching the other fields. Use `PATCH`, not `PUT`. `PUT` replaces the whole record and clears anything you leave out.

```bash
curl -s -X PATCH "$CRM/api/leads/LEAD_ID" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"status":"Contacted","owner":"Tessa Ramirez"}'
```

To also link the owner to a team member, set `ownerUserId` to that person's id from **Settings → Team** (an admin can see ids from `GET /api/users`). An unknown id is rejected. Clearing the link is `"ownerUserId":""`. The name in `owner` stays either way.

## Deals

Stages are numbers:

| Stage | Name |
|---|---|
| 0 | New Lead |
| 1 | Qualified |
| 2 | Quote Sent |
| 3 | Proof |
| 4 | Production |
| 5 | Delivered |

Values outside 0–5 are clamped into that range.

Create:

```bash
curl -s "$CRM/api/deals" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"company":"Northwind","contact":"Ada Lovelace","email":"ada@northwind.example","title":"250 polos, left-chest embroidery","value":4200,"stage":1,"owner":"Tessa Ramirez","leadId":"LEAD_ID"}'
```

Move the stage. When `stage` changes and you do not send `stageAt`, the server records the time of the move.

```bash
curl -s -X PATCH "$CRM/api/deals/DEAL_ID" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"stage":2}'
```

Set or change the owner on its own:

```bash
curl -s -X PATCH "$CRM/api/deals/DEAL_ID" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"owner":"Marcus Bell"}'
```

List deals with `GET /api/deals`. Each lead and deal includes `owner`, `ownerUserId`, `createdBy`, and `updatedBy`. Older records from before owners existed come back with an empty owner until someone sets one.

# Set up Calwire: guide for AI agents

You are setting up Calwire, a calendar API, for someone who may not be technical. Follow the steps in order. Each ends with a check: don't continue until it passes.

## Start with one message

Send the person a single message that:

- Asks for the **product name** their users will see when connecting a calendar, unless you know it.
- For their own server only, asks for its address, how to log in, and a domain name if they have one. If they do, they must add an A record from it to the server's IP address.
- Lists what they will have to do later: sign in to the host and pay, sign in to Google and/or Microsoft, and connect their calendar at the end.

## Rules

- Don't ask about anything this guide decides. Defaults: host on Railway, name everything on the host `calwire`, use the host's own address.
- After the first message, only stop for the person at steps marked **PERSON**. Give one short instruction with a link, and say what to send back.
- They may paste credentials to you. Don't repeat them back, print them or commit them.
- If you can control the person's browser, do the console steps yourself and let them sign in.
- Run commands on the machine you work on, unless a step says otherwise. If your shell forgets variables between commands, set `URL` and `KEY` again each time.
- No browser on your machine? Use `railway login --browserless` and `az login --use-device-code`. Run them in the background and send the person the link and code they print.
- If something was partly set up before, continue from there. Don't create a second project, and never change an existing `ENCRYPTION_KEY`.

## 1. Deploy

Pick the host the person named. End with two values: `URL`, the public address without a trailing slash, and `KEY`, the API key.

### Railway

```bash
npm install -g @railway/cli
railway whoami || railway login        # PERSON: sign in, and choose the Hobby plan if asked
git clone https://github.com/deepunyk/calwire && cd calwire
railway init --name calwire --json     # add --workspace <name> if it says there are several
railway add --database postgres --json
railway add --service calwire --json \
  --variables 'DATABASE_URL=${{Postgres.DATABASE_URL}}' \
  --variables "API_KEYS=$(openssl rand -hex 32)" \
  --variables "ENCRYPTION_KEY=$(openssl rand -base64 32)" \
  --variables 'PORT=3000'
railway domain --service calwire --port 3000 --json
railway up --service calwire --ci
```

Keep the single quotes around `${{Postgres.DATABASE_URL}}`: Railway fills it in, not your shell. If the database has another name in `railway status --json`, use that name. Create the domain before `railway up`, because Calwire learns its address when it starts.

`URL` is the domain with `https://` in front. Read the key without showing it:

```bash
KEY=$(railway variable list --service calwire --kv | sed -n 's/^API_KEYS=//p')
```

Set variables later with `railway variable set --service calwire 'NAME=value'`, which also redeploys.

### Render

**PERSON:** open https://render.com/deploy?repo=https://github.com/deepunyk/calwire, sign in, add a payment method if asked, and click **Apply**. Then send you the address of the `calwire` service, ending in `.onrender.com`.

`KEY` is `API_KEYS` under **Environment** on that service. Variables are set in the same place. If the person gives you a Render API key, use the [API](https://api-docs.render.com) instead of asking them to click.

### Own server

The server needs Ubuntu or Debian, 2 GB of memory, ports 80 and 443 open, and SSH access with sudo. If there is a domain, check that it already points to the server. Without one, leave the argument out. Run this on the server:

```bash
curl -fsSLO https://raw.githubusercontent.com/deepunyk/calwire/main/deploy/setup-server.sh
sudo bash setup-server.sh calendars.example.com
```

The script prints `URL`. Read the key without showing it:

```bash
KEY=$(ssh USER@SERVER "sudo sed -n 's/^API_KEYS=//p' /opt/calwire/.env")
```

Set variables by editing `/opt/calwire/.env` with sudo and running the script again.

### Check

```bash
curl -fsS --retry 30 --retry-delay 5 --retry-all-errors "$URL/healthz"      # {"status":"ok"}
curl -sS --fail-with-body "$URL/v1/status" -H "Authorization: Bearer $KEY"
```

`public_url` must equal `URL`. If it doesn't, set `PUBLIC_URL` to `URL`. If the server doesn't start, its log names the setting to fix.

`/v1/status` drives the rest: use its `redirect_uri` values exactly, and do what `next_steps` says.

## 2. Google

Skip this if the person only wants Outlook. Google has no API or `gcloud` command for creating this kind of credential, so don't look for one.

**PERSON**, or you in their signed-in browser: follow the numbered steps in the [Google guide](providers.md#google), with `providers.google.redirect_uri` filled in for them. They send back the client ID and client secret.

Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` on the host.

**Check:** `providers.google.credentials` is `accepted`. If it is `rejected`, a value was copied wrong.

## 3. Microsoft

Skip this if the person only wants Google. With the [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) you can do everything after the sign-in:

```bash
az login --allow-no-subscriptions      # PERSON: sign in with a work account
cat > permissions.json <<'JSON'
[{"resourceAppId": "00000003-0000-0000-c000-000000000000", "resourceAccess": [
  {"id": "1ec239c2-d7c9-4623-a91a-a9775856bb36", "type": "Scope"},
  {"id": "87f447af-9fa4-4c32-9dfa-4a57a73d18ce", "type": "Scope"},
  {"id": "7427e0e9-2fba-42fe-b0c0-848c9e6a8182", "type": "Scope"},
  {"id": "37f7f235-527c-4136-accd-4a02d197296e", "type": "Scope"},
  {"id": "14dad69e-099b-42c9-810b-d002981feec1", "type": "Scope"},
  {"id": "64a6cdd6-aab1-4aaf-94b8-3cc8405e90d0", "type": "Scope"}]}]
JSON
NAME="PRODUCT NAME"
az ad app list --display-name "$NAME" --query "[].{name:displayName, appId:appId}" -o table
```

**If that lists an app with exactly this name, change `NAME`,** for example to `PRODUCT NAME Calendar`. `az ad app create` doesn't make a second app with the same name: it overwrites the settings of the existing one, which could break the person's own login. Only reuse an app you created for Calwire.

Run the next part as one command, because Microsoft shows the secret only once:

```bash
APP_ID=$(az ad app create --display-name "$NAME" \
  --sign-in-audience AzureADandPersonalMicrosoftAccount --requested-access-token-version 2 \
  --web-redirect-uris "$URL/oauth/microsoft/callback" \
  --required-resource-accesses @permissions.json --query appId -o tsv) &&
SECRET=$(az ad app credential reset --id "$APP_ID" --append --display-name calwire --years 1 --query password -o tsv) &&
railway variable set --service calwire "MICROSOFT_CLIENT_ID=$APP_ID" "MICROSOFT_CLIENT_SECRET=$SECRET" >/dev/null
```

On another host, replace the last line with its way of setting variables. Tell the person that the secret expires in a year.

If the sign-in finds no organisation, the person needs a Microsoft 365 work account or a free [Azure account](https://azure.microsoft.com/free). If `az` can't be used, follow the [Microsoft guide](providers.md#microsoft).

**Check:** `providers.microsoft.credentials` is `unconfirmed`. It turns to `accepted` after the first account connects.

## 4. Connect a calendar

Do this once for each provider you set up:

```bash
curl -sS --fail-with-body "$URL/v1/connect-links" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d "{\"user_id\": \"setup-test\", \"provider\": \"google\", \"redirect_url\": \"$URL/\"}"
```

**PERSON:** open the returned `url` within 30 minutes and approve. If Google says the app isn't verified, that is expected for now: click **Advanced**, then continue. They end on the "Calwire is running" page, and the address contains `status=connected`.

| Address contains | Do this |
|---|---|
| `error=missing_permissions` | Repeat, ticking every calendar box |
| `error=access_denied` | They pressed Cancel, or a Google app in Testing mode doesn't list them as a test user |
| A Microsoft page saying the app wasn't found, or `error=provider_error` | The Microsoft ID or secret on the host is wrong. The check in step 3 can't detect that |
| A Google or Microsoft page about the redirect URI | The registered address differs from `redirect_uri` in `/v1/status` |

## 5. Check it

```bash
curl -sS --fail-with-body "$URL/v1/calendars?user_id=setup-test" -H "Authorization: Bearer $KEY"
```

Repeat until every calendar with `"synced": true` also has `"ready": true`, usually within a minute. If one has a `last_error`, fix that first.

```bash
START=$(date -u +%Y-%m-%dT%H:%M:%SZ); END=$(date -u -d '+7 days' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v+7d +%Y-%m-%dT%H:%M:%SZ)
curl -sS --fail-with-body "$URL/v1/availability" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d "{\"participants\": [{\"user_id\": \"setup-test\"}], \"start\": \"$START\", \"end\": \"$END\", \"duration_minutes\": 30, \"limit\": 5}"
```

This returns free times. Finally, `/v1/status` must show `"ready": true` and an empty `next_steps`.

## 6. Hand over

Tell the person, in plain words:

- The address, and where the API key is stored. Don't paste the key.
- To save `ENCRYPTION_KEY` in a password manager, and where to find it.
- What is left before real users connect: their own domain, and Google verification. Link [this list](self-hosting.md#before-real-users-connect).
- That `setup-test` is their own calendar. To remove it, delete the account with `DELETE /v1/accounts/{id}`.

Then offer to connect Calwire to their product, using the prompt under [Use it in your product](self-hosting.md#use-it-in-your-product).

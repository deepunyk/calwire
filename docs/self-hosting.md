# Host Calwire yourself

You don't need to be a developer. The easiest way is to give the job to an AI agent that can run commands, like Claude Code or Codex.

## Let an agent do it

Paste this into your agent:

```text
Set up Calwire for me by following this guide exactly:
https://raw.githubusercontent.com/deepunyk/calwire/main/docs/agent-setup.md

Host it on Railway. Connect Google and Outlook calendars.
Do everything you can yourself. Only stop when I have to sign in, pay or approve something.
```

Change "Railway" to "Render" or "my own server at 203.0.113.10" if you prefer, and leave out Google or Outlook if you only need one.

It starts by asking for your product's name, which people see when they connect a calendar.

**What it will still need from you.** No agent can do these, because they prove who you are:

1. Sign in to the hosting company and add a payment method.
2. Sign in to Google. Google only lets a person create the credentials, so you or an agent that controls your browser click through one form.
3. Sign in to Microsoft, if you want Outlook.
4. Connect your own calendar at the end, as a test.

## Which host?

| | Best for | Cost |
|---|---|---|
| [Railway](#railway) | Letting an agent do nearly everything | From $5 a month, depending on use |
| [Render](#render) | Doing it yourself by clicking, without commands | About $13 a month |
| [Your own server](#your-own-server) | Full control, or keeping data in a certain place | Whatever the server costs |

The own-server install is tested. The Railway and Render steps have not been tried end to end yet, so please [tell us](https://github.com/deepunyk/calwire/issues) if one fails.

Check the hosts' own pages for current prices. Free plans don't work: they put the server to sleep, and it has to stay awake to notice calendar changes.

## Render

1. Open [this link](https://render.com/deploy?repo=https://github.com/deepunyk/calwire), sign in and approve. It creates Calwire and its database. The first start takes a few minutes.
2. Open the `calwire` service and click the address at the top, which ends in `.onrender.com`. You should see "Calwire is running".
3. Follow the [Google and Microsoft steps](providers.md). That page shows the redirect addresses you need.
4. Back in Render, open **Environment**, add the values you got, for example `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and save. Calwire restarts.
5. Your API key is on the same page, under `API_KEYS`. Whoever builds your product needs it, along with the address.

## Railway

Use the prompt above, or follow the Railway steps in the [agent guide](agent-setup.md#railway) yourself. They are commands you can copy.

## Your own server

You need an Ubuntu or Debian server with 2 GB of memory, ports 80 and 443 open, and a domain name that points to it. Any provider works, such as Hetzner, DigitalOcean or AWS. Then run this on the server:

```bash
curl -fsSLO https://raw.githubusercontent.com/deepunyk/calwire/main/deploy/setup-server.sh
sudo bash setup-server.sh calendars.example.com
```

It installs Docker, creates passwords and keys, and gets an HTTPS certificate. When it finishes it prints the redirect addresses for the [Google and Microsoft steps](providers.md). Add the credentials to `/opt/calwire/.env` and run the script again.

No domain yet? Leave it out, and the script uses a temporary address based on your server's IP. That's fine for trying it, but get a real domain before you invite users.

## Check that it works

Ask your agent to run the [final check](agent-setup.md#5-check-it), or open `/docs` on your address, click **Authorize**, paste your API key and try **GET /v1/status**. It tests your credentials and lists what is left to do.

## Before real users connect

- **Use your own domain,** like `calendars.yourcompany.com`. Google only verifies apps on a domain you own. After changing it, set `PUBLIC_URL` to the new address and update the redirect address at Google and Microsoft.
- **Get verified by Google.** Until then people see a warning, and only 100 can ever connect. If everyone is in your own Google Workspace you can skip this. See [provider setup](providers.md#google).
- **Save `ENCRYPTION_KEY`** in a password manager. If it is lost, everyone has to connect again.
- **Turn on database backups.** Hosts offer this for managed databases. On your own server, run this daily and copy the file elsewhere:

  ```bash
  cd /opt/calwire && docker compose exec -T postgres pg_dump -U calwire calwire | gzip > calwire-backup.sql.gz
  ```

## Update

- **Railway:** ask your agent, or run `git pull` and `railway up --service calwire` in the `calwire` folder.
- **Render:** updates arrive by themselves if auto-deploy is on. Otherwise click **Manual Deploy**.
- **Your own server:** run `setup-server.sh` again. It keeps your settings and data.

## Use it in your product

Once it runs, your agent can build it in. Paste this in your product's code folder:

```text
Add calendar connections and booking to this product using our Calwire server.
The API is described at https://YOUR-ADDRESS/docs/json and explained at
https://raw.githubusercontent.com/deepunyk/calwire/main/README.md

Read CALWIRE_URL and CALWIRE_API_KEY from the environment and only use them on the backend.
Use our own user ID as user_id. Add a "Connect calendar" button that creates a connect link,
and handle account.needs_reconnect by asking the user to connect again.
```

Stuck? [Open an issue](https://github.com/deepunyk/calwire/issues) and include what `/v1/status` says. It contains no passwords or keys.

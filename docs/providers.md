# Provider setup

You register your own app with each provider, so the consent screen shows your product's name and nobody else can access your users' calendars. You need the redirect address for each one: open your Calwire address in a browser to see them.

## Google

Google changes these pages now and then, so a name may differ slightly.

1. Open the [Google Cloud console](https://console.cloud.google.com/projectcreate), sign in and create a project named after your product.
2. [Enable the Google Calendar API](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com). Check that your new project is selected at the top.
3. Open [Google Auth Platform](https://console.cloud.google.com/auth/overview) and click **Get started**. Enter your product's name and your email. For the audience, choose:
   - **Internal** if only people in your own Google Workspace will connect. You can skip step 7.
   - **External** in every other case.
4. Open [Data Access](https://console.cloud.google.com/auth/scopes), click **Add or remove scopes**, paste these two lines under **Manually add scopes**, then add, update and save:
   ```text
   https://www.googleapis.com/auth/calendar.events
   https://www.googleapis.com/auth/calendar.calendarlist.readonly
   ```
5. Open [Clients](https://console.cloud.google.com/auth/clients) and click **Create client**. Choose **Web application**. Under **Authorized redirect URIs**, add your Google redirect address, for example `https://calendars.example.com/oauth/google/callback`.
6. Copy the **client ID** and **client secret** right away: these are `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
7. Open [Audience](https://console.cloud.google.com/auth/audience) and click **Publish app**. Left in Testing, only people you list can connect, and they are disconnected after seven days.

After publishing, people see a warning that the app isn't verified, and at most 100 can ever connect. Before you launch, submit the app under [Verification Center](https://console.cloud.google.com/auth/verification). You need your own domain, a home page and a privacy policy on it.

## Microsoft

You need a Microsoft 365 work account or an Azure account.

1. Open [App registrations](https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade) and click **New registration**.
2. Enter your product's name. Choose accounts in any organisation and personal Microsoft accounts.
3. Under **Redirect URI**, choose **Web** and enter your Microsoft redirect address, for example `https://calendars.example.com/oauth/microsoft/callback`. Click **Register**.
4. Copy the **Application (client) ID**: this is `MICROSOFT_CLIENT_ID`.
5. Open **API permissions**, **Add a permission**, **Microsoft Graph**, **Delegated permissions**. Tick `Calendars.ReadWrite`, `MailboxSettings.Read`, `offline_access`, `openid`, `profile` and `email`.
6. Open **Certificates & secrets** and click **New client secret**. Copy its **Value**, not its ID: this is `MICROSOFT_CLIENT_SECRET`.

Secrets expire, so put the date in your calendar. When one does, syncing stops until you replace it.

If only one organisation may connect, choose that option in step 2 and set `MICROSOFT_TENANT` to its tenant ID.

Some organisations only let an admin approve apps. Their users see "Need admin approval" when they connect.

## Notifications

Google and Microsoft can only send change notifications to a public HTTPS address. When `PUBLIC_URL` starts with `https://`, Calwire subscribes automatically. The providers must be able to reach `/hooks/*`, and your users' browsers need `/connect/*` and `/oauth/*`. Everything under `/v1` and `/docs` can stay private.

Without HTTPS, for example on your own machine, calendars are polled every `POLL_INTERVAL_SECONDS`.

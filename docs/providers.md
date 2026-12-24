# Provider setup

You register your own app with each provider, so the consent screen shows your product's name and nobody else can access your users' calendars. Replace `https://calendars.example.com` with your `PUBLIC_URL`.

## Google

1. In the [Google Cloud console](https://console.cloud.google.com), create a project and enable the **Google Calendar API**.
2. Under **Google Auth Platform**, set up the consent screen and add these scopes:
   - `https://www.googleapis.com/auth/calendar.events`
   - `https://www.googleapis.com/auth/calendar.calendarlist.readonly`
3. Create an OAuth client of type **Web application** with the redirect URI `https://calendars.example.com/oauth/google/callback`.
4. Put its ID and secret in `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

If everyone who connects is in your own Google Workspace, choose the **Internal** user type and you are done. Otherwise, submit the app for verification before launch. Until then, only a limited number of people can connect and they see a warning. In **Testing** mode, access also expires after seven days, which shows up here as `account.needs_reconnect`.

## Microsoft

1. In the [Entra admin center](https://entra.microsoft.com), register an app. Choose who can sign in: usually accounts in any organisation, plus personal accounts if you want Outlook.com users.
2. Add a **Web** redirect URI: `https://calendars.example.com/oauth/microsoft/callback`.
3. Under **API permissions**, add these delegated Microsoft Graph permissions: `Calendars.ReadWrite`, `MailboxSettings.Read`, `offline_access`, `openid`, `profile`, `email`.
4. Create a client secret. Put it in `MICROSOFT_CLIENT_SECRET` and the application ID in `MICROSOFT_CLIENT_ID`.

If the app only allows one organisation, set `MICROSOFT_TENANT` to its tenant ID. Client secrets expire, so note the date: when one does, syncing stops until you replace it.

Some organisations only let an admin approve apps. Their users see "Need admin approval" when they connect.

## Notifications

Google and Microsoft can only send change notifications to a public HTTPS address. When `PUBLIC_URL` starts with `https://`, Calwire subscribes automatically. The providers must be able to reach `/hooks/*`, and your users' browsers need `/connect/*` and `/oauth/*`. Everything under `/v1` and `/docs` can stay private.

Without HTTPS, for example on your own machine, calendars are polled every `POLL_INTERVAL_SECONDS`.

# Status page

Schools need one place to see whether EdForge is up, that does not depend on EdForge being up. This is a
single static page. It adds no paid service and no alarm.

## Shape

- One file, `status.html`, with the current state inlined and no script that calls the API. It must load when
  the API and the app are both down.
- Host it on a static origin that is separate from the app, with its own address and its own copy of the file. Do not
  use the tenant web stack's bucket or distribution: they serve the app and go down with it. Never serve it from the
  same Lambda or API Gateway as the app either.
- State is one of `operational`, `degraded`, `outage`, `maintenance`, with a time in the school's local
  time zone and one plain sentence. No tenant names, ids, account ids or error text.

## Updating

The owner edits the one `state` block and publishes the file. There is no automatic update on purpose: an
alarm that flips a public page can announce a false outage.

```html
<!-- state: operational | degraded | outage | maintenance -->
<main data-state="operational">
  <h1>EdForge is running normally</h1>
  <p>Last checked: <time datetime="2026-12-17T10:00:00+05:45">Dec 17, 10:00 (Nepal time)</time></p>
  <p>Problem? Call your school support contact.</p>
</main>
```

## When to change it

| Trigger | State | Sentence to publish |
|---|---|---|
| The nightly health email names a disabled trigger or table and users are affected | `degraded` | Some features are slow or delayed. We are working on it. |
| Jobs-DLQ alarm or API errors for over 30 minutes | `degraded` | Reports and bulk jobs are delayed. Saving and viewing still work. |
| App or API unreachable | `outage` | EdForge is not reachable. We are working on it and will update here. |
| Planned deploy window | `maintenance` | Planned update in progress until `<time>`. |
| Recovered | `operational` | Back to normal. |

After any `degraded` or `outage` entry, record the cause in the incident notes, not on the page.

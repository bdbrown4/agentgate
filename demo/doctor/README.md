# Hosted AgentGate Doctor

[GitHub Pages](https://bdbrown4.github.io/agentgate/doctor/) serves the
[interface](../../site/doctor.mjs). [origin.txt](origin.txt) selects the
separate Vercel API. Its [root URL](https://agentgate-doctor.vercel.app/) redirects visitors
to the interface. The private [CLI builder](../../docs/doctor.md) works
without that service. Neither deployment requires an npm release.

## Build and publish

From the repository root, use Node 22 with the development dependencies installed.

```sh
node --experimental-strip-types --test sdks/typescript/test/doctor-published.test.ts sdks/typescript/test/hosted-doctor.test.ts
npm run doctor:build
node demo/doctor/check-build.mjs
```

[The build](build.mjs) recreates `demo/doctor/out/doctor`. Copy only that
directory's contents into a clean deployment folder. Confirm the
`agentgate-doctor` project on Vercel Hobby and keep paid spend at $0.
Run `vercel deploy --prod` from the copy. The [Pages workflow](../../.github/workflows/pages.yml)
publishes the interface on merge to main.

## Verify and roll back

Check that [health](https://agentgate-doctor.vercel.app/health) returns
HTTP 200 with `{"ok":true}`. Open [Doctor](https://bdbrown4.github.io/agentgate/doctor/)
and choose **Run live example**. Expect all three assessments to pass,
three tools listed and zero tool calls for the [sample catalog](https://agentgate-mentor-catalog.vercel.app/).

If verification fails, restore the last healthy deployment in Vercel.
For interface regressions, revert the affected Pages change and let the
workflow republish. Repeat both checks.

## Limits and privacy

[The API](api.ts) allows six submissions per client IP and twelve checks per
hostname per minute, with eight concurrent checks and one per hostname.
These counters live in each worker and reset on restart. Respect `Retry-After`
on HTTP 429.

Submit only public HTTPS pages you have permission to check. [Doctor](service.ts)
follows advertised same-origin links and skips redirects and credentials.
Each run allows 24 requests and 11 seconds. The app stores no reports and
returns only assessments, statuses, counts, timing and version information.
Raw responses and tool names stay out of reports. Copies and downloads
include the submitted URL. Platform and destination logs have independent
retention policies.

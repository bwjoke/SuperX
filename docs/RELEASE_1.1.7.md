# SuperX 1.1.7 — Browsing history and X post controls

Published [GitHub Stable/Latest v1.1.7](https://github.com/bwjoke/SuperX/releases/tag/v1.1.7) on December 23, 2026 at 13:56:28 Asia/Shanghai (`2026-12-23T05:56:28Z`) from [commit 3660959](https://github.com/bwjoke/SuperX/commit/36609592487e08cfb945f16211ec4c56f6910096).

The maintainer confirmed publication on the [Chrome Web Store](https://chromewebstore.google.com/detail/superx/clcflilaihhnnglfamdblhopokpnlioo). On 2026-12-23 the English listing showed version **1.1.7**, updated December 16, 2026. The listing date and verification date are separate.

## What changed

- The 24-hour history shows available author avatars, photos, video covers, quotes and repost attribution. Search also covers quoted text, repost attribution and image descriptions. Photos can be enlarged and browsed. Videos open on X.
- SuperX stays in the post header when Grok moves to the lower action bar. It uses the header’s More button as an anchor and continues to support layouts with Grok at the top.
- Permissions are unchanged. History remains local. Viewing saved media can request images from X’s CDN without a referrer. Searching or reading saved answers does not trigger a model request. See [Privacy](../PRIVACY.md).

## Package comparison

| File | SHA-256 |
| --- | --- |
| Original upload ZIP, `SuperX-1.1.7.zip` | `d936d7f1f1f56b9ee5018d8df1d968715ab338401c3b0f5e0caeba958968f50e` |
| Google-delivered CRX3, retrieved 2026-12-23 | `9198fb6cce2f686d8bf330c39b94fb73d4d6874090139d814f6b4a62c2636b91` |

Compared the public download for item `clcflilaihhnnglfamdblhopokpnlioo` with the preserved 52-file upload ZIP. All 51 non-manifest files match byte for byte. The only manifest change was Google's `update_url` (`https://clients2.google.com/service/update2/crx`). The only extra file was `_metadata/verified_contents.json`. The comparison did not install the CRX or independently verify its signature.

## Validation

- [Windows, macOS and Ubuntu CI](https://github.com/bwjoke/SuperX/actions/runs/51260609950) and the [release build](https://github.com/bwjoke/SuperX/actions/runs/51260609569) passed. The 133-file public source export passed 1,389 tests and reproduced all seven release files byte for byte.
- All seven anonymous downloads matched the locally verified bundle. Both installation ZIPs and the [Latest download](https://github.com/bwjoke/SuperX/releases/latest/download/SuperX.zip) match the original store upload. Source ZIP SHA-256 is `981761bc3b3684899b8f7e91db9268a4f3842f791f6362b3f926d8667d94faff`.
- The 1.1.6 tag and all seven original attachments were preserved. This publication record was completed on the main branch after publication.
- Both `/privacy` and `/privacy/` served the verified [bilingual 1.1.7 policy](https://superx.vip/privacy/) over HTTPS. The homepage matched its pre-deployment contents.

The upload candidate passed 1,389 automated tests, syntax checks for 69 JavaScript files and checks for 13 localized package descriptions. All packaged files except the manifest and privacy page matched the previously tested X header candidate. These checks do not establish fresh-install or upgrade behavior for the store build, or new Edge, macOS or provider acceptance.

See [release channels](RELEASE_CHANNELS.md) for current download links and publication status.

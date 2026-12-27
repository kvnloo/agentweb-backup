## ENG-3868: the PDF export only opens public addresses (2026-12-27)

- HTML given to `renderHtmlToPdf` (`POST /api/files/export-pdf`, `convert_to_pdf`) could make Chrome open an address inside our own network, and the answer appeared in the PDF. Chrome now starts behind `utils/publicOnlyProxy.ts`, as the LinkedIn link preview does. The PDF is still made, without the refused part. A `url` that is internal, or redirects to an internal address, still fails with an error.
- ENG-3869: Chrome behind that proxy gets `--webrtc-ip-handling-policy=disable_non_proxied_udp`, because WebRTC doesn't use the proxy and could send small UDP packets inside our network.

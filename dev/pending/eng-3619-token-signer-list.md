## ENG-3619: token signer list includes the reply digest stop link (2026-12-23)

- `security.loginToken.test.ts` failed on main because `services/replyDigestStopLink.ts` wasn't on its lists. It signs with its own derived key, so it is listed there. Test only.

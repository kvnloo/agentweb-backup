// Fix: "Ask for read access first, write access later".
// Scopes are the ones listed on zomamcp.com/security. If Zoma uses Facebook Login for Business,
// make two configurations with these scopes and pass config_id instead of scope.
export const META_READ = ["ads_read", "pages_show_list"];
export const META_WRITE = ["ads_read", "ads_management", "pages_show_list", "pages_read_engagement"];

export function metaAuthUrl({ level = "read", appId, redirectUri, state, version, configId }) {
  if (!state) throw new Error("state is required");
  const u = new URL(`https://www.facebook.com/${version}/dialog/oauth`);
  u.search = new URLSearchParams({ client_id: appId, redirect_uri: redirectUri, state, response_type: "code",
    ...(configId ? { config_id: configId } : { scope: (level === "write" ? META_WRITE : META_READ).join(",") }),
    ...(level === "write" ? { auth_type: "rerequest" } : {}) });
  return u.href;
}
// granted: the permission names Meta reports as granted for this user.
export const missingForWrite = granted => META_WRITE.filter(s => !granted.includes(s));

// Call before the first Meta change. People who already granted everything are never asked again.
export function writeGate(granted, link) {
  const missing = missingForWrite(granted);
  if (!missing.length) return null;
  return { content: [{ type: "text", text: `This is the first change on this Meta account, so Zoma needs permission to edit ads. Show the user this link:\n${link}\nThey will still see a preview and approve it before anything changes. When they're done, make the same call again.` }],
    isError: true, structuredContent: { reason: "write_permission_needed", missing, connect_url: link } };
}
export const READ_SCREEN = "Zoma starts with read access only. It can report on your Meta ads, but it can't change them. If you ask for a change later, we'll ask for permission then.";
export const GOOGLE_SCREEN = "Google offers one permission for both reading and changing ads. Zoma only changes something after you see a preview and approve it.";

/** Only the local editor's main frame may request user-initiated fullscreen. */
export function installPreviewPermissions(contents, uiUrl) {
  contents.session.setPermissionRequestHandler((sender, permission, reply, details) => {
    reply(permission === 'fullscreen' && sender === contents && !contents.isDestroyed() &&
      details?.isMainFrame === true && details.requestingUrl === uiUrl && contents.getURL() === uiUrl);
  });
}

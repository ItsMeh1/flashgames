/* Flash Games — identify Eaglercraft builds for the player.
 *
 * The old GPU/WebGL status chip was removed from the player, so this module
 * now only answers "is this an Eaglercraft build?" for the audio/music shim.
 * It never patches canvas contexts or eaglercraftXOpts.
 */
(() => {
  'use strict';

  const clean = (value) => String(value ?? '').trim();
  const EAGLER_TARGET = /(?:^|[^a-z0-9])(eaglercraft|eagler|pixelclient|astraclient|shadownet|tuff[ _-]?client|resent[ _-]?client|wurst)/i;
  const EAGLER_FILE = /\/offline\/(?:1\.21|26\.2|26\.3)\.html?(?:$|[?#])/i;

  function isEagler(game, source = '', doc = '') {
    const tags = Array.isArray(game?.tags) ? game.tags.join(' ') : '';
    const label = [
      game?.zone, game?.category, game?.source, game?.name, game?.title,
      tags, game?.rawUrl, game?.url, source
    ].filter(Boolean).join(' ');
    if (clean(game?.zone).toUpperCase() === 'EAGLERCRAFT' || EAGLER_TARGET.test(label) || EAGLER_FILE.test(label)) return true;
    // A client cached without its manifest metadata still identifies itself in
    // the first boot script. Only inspect the head so a 50 MB payload is cheap.
    return !!doc && /eaglercraftXOpts|eaglercraftXIwaBundleURL|EaglercraftX/i.test(String(doc).slice(0, 2500000));
  }

  window.FlashEaglerGPU = Object.freeze({ isEagler });
})();

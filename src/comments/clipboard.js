/* GENERATED FROM src/comments/clipboard.ts — do not edit.
 * Rebuild: node tools/scripts/build-embedded-ts.ts (or `just embedded`).
 * The .js beside each source is build output; the pairing is locked by
 * cargo test --test embedded_ts. */
(() => {
  var __async = (__this, __arguments, generator) => {
    return new Promise((resolve, reject) => {
      var fulfilled = (value) => {
        try {
          step(generator.next(value));
        } catch (e) {
          reject(e);
        }
      };
      var rejected = (value) => {
        try {
          step(generator.throw(value));
        } catch (e) {
          reject(e);
        }
      };
      var step = (x) => x.done ? resolve(x.value) : Promise.resolve(x.value).then(fulfilled, rejected);
      step((generator = generator.apply(__this, __arguments)).next());
    });
  };
  (function() {
    function copyToClipboard(text) {
      return __async(this, null, function* () {
        try {
          yield navigator.clipboard.writeText(text);
          return true;
        } catch (e) {
        }
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        try {
          return document.execCommand("copy");
        } catch (e) {
          return false;
        } finally {
          document.body.removeChild(ta);
        }
      });
    }
    if (!window.lagrangeCopy) {
      window.lagrangeCopy = copyToClipboard;
    }
  })();
})();

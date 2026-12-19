import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";

const original = Symbol.for("magpie.fitContextWindow");
const REMOTE_COMPACTION_PATTERN = /gpt/i;

export default function() {
  const proto = ModelRegistry.prototype;
  const fit: ModelRegistry["fitContextWindow"] = Reflect.get(proto, original) ?? proto.fitContextWindow;
  Reflect.set(proto, original, fit);
  proto.fitContextWindow = function(model, settings) {
    const fitted = fit.call(this, model, settings);
    if (fitted.provider === "magpie") {
      const enabled = REMOTE_COMPACTION_PATTERN.test(fitted.id);
      if (fitted.remoteCompaction?.enabled !== enabled || (enabled && !fitted.remoteCompaction.v2StreamingEnabled)) {
        fitted.remoteCompaction = { ...fitted.remoteCompaction, enabled, v2StreamingEnabled: enabled };
      }
    }
    return fitted;
  };
}

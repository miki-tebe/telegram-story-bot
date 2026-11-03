// teleproto lazily generates TL readers with new Function(). Workers forbid
// that during requests. Keep its field codecs and use ordinary closures for
// the reader/copier hot paths instead. The dependency version is pinned.
export function transformTelegramCodec(code) {
  const start = code.indexOf("function compileFieldsReader(context, fields) {");
  if (start < 0 || !code.slice(start).includes('return new Function("target", "source"')) {
    throw new Error("teleproto's codec changed; review the Worker codec adapter before upgrading.");
  }
  return code.slice(0, start) + `
function compileFieldsReader(context, fields) {
  return function read(reader, target) {
    for (const field of fields) {
      if (!field.isFlag) {
        target[field.name] = readField(context, reader, field);
      } else {
        const set = (target[fields[field.flagField].name] & (1 << field.flagBit)) !== 0;
        target[field.name] = field.type === "true" ? set : set ? readField(context, reader, field) : null;
      }
    }
  };
}
function compileFieldsCopier(fields) {
  return function copy(target, source) {
    for (const field of fields) target[field.name] = source[field.name];
  };
}
`;
}

export function telegramWorkerCodec() {
  return {
    name: "telegram-worker-codec", enforce: "pre",
    transform(code, id) {
      if (!id.replaceAll("\\", "/").split("?")[0].endsWith("/teleproto/tl/runtime/fieldCodec.js")) return;
      return { code: transformTelegramCodec(code), map: null };
    },
  };
}

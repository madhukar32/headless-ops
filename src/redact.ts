const SECRET_NAME = /(TOKEN|SECRET|KEY|PASSWORD)$/;

/** Keep credentials out of logs and job records: Claude tokens by shape, everything else by value. */
export function redact(text: string): string {
  let out = text.replace(/sk-ant-[A-Za-z0-9_-]+/g, "[token]");
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.length >= 8 && SECRET_NAME.test(name)) out = out.replaceAll(value, `[${name}]`);
  }
  return out;
}

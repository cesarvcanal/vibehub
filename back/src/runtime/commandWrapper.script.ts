import { shQuote } from "./host.js";

export function installCommandWrapperLines(wrapper: {
  realPath: string; wrapperPath: string; marker: string; source: string;
}): string[] {
  const source = shQuote(wrapper.source);
  const target = shQuote(wrapper.wrapperPath);
  return [
    `if [ -x ${shQuote(wrapper.realPath)} ] && { [ ! -e ${target} ] || grep -q ${wrapper.marker} ${target}; } &&` +
      ` ! printf '%s' ${source} | cmp -s - ${target}; then`,
    `  T=$(mktemp ${shQuote(`${wrapper.wrapperPath}.XXXXXX`)}) && printf '%s' ${source} > "$T" && chmod 755 "$T" &&` +
      ` mv -f "$T" ${target} || rm -f "$T"`,
    "fi",
  ];
}

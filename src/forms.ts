/** Plain attribute maps for a host-rendered, human-reviewed WebMCP form. */
export interface WebMcpFormOptions {
  name: string;
  description: string;
  /** Set to false when the action is unavailable or the form is hidden. */
  enabled?: boolean;
  /** Include names already used on this page, including imperative tools. */
  reservedNames?: Iterable<string>;
}

export interface WebMcpFieldOptions {
  description: string;
  title?: string;
}

/**
 * Spread `form` on the form and `field(...)` on each named control.
 * The browser owns discovery and removal. No script, event handler or
 * automatic submission is installed. Keep the visible submit button and
 * validate the reviewed values in the host's normal submission path.
 */
export function webMcpForm({ name, description, enabled = true, reservedNames }: WebMcpFormOptions) {
  // Leave the ordinary form intact if a registration would be ambiguous.
  const active = enabled && /^[a-zA-Z0-9_.-]{1,128}$/.test(name) &&
    !!description.trim() && !new Set(typeof reservedNames === 'string' ? [reservedNames] : reservedNames).has(name);
  return {
    form: active ? { toolname: name, tooldescription: description } : {},
    field<N extends string>(name: N, { description, title }: WebMcpFieldOptions) {
      return {
        name,
        ...(active && name.trim() && description.trim() && {
          toolparamdescription: description,
          ...(title?.trim() && { toolparamtitle: title }),
        }),
      };
    },
  };
}

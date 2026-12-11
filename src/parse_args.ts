import { toKebabCase, toSnakeCase } from "@std/text";
import { parseArgs as stdParseArgs } from "@std/cli/parse-args";
import { getFieldNames } from "./reflect.ts";
import type { Metadata } from "./metadata.ts";
import type { ClinferRunConfig, Obj } from "./types.ts";

/**
 * Result of parseArgs()
 */
export type ParseResult = {
  options: {
    [index: string]:
      | string
      | boolean
      | number
      | undefined
      | (string | number)[];
  };
  command?: string;
  commandArgs: (string | number)[];
};

/**
 * An object and the clinfer metadata extracted from it.
 * Several sources can be merged to parse the options of a command and of its
 * subcommands in the same pass.
 */
export type ParseSource<O extends Obj = Obj> = {
  obj: O;
  metadata: Metadata<O>;
  /**
   * Force the noCommand mode for this level (default: metadata.noCommand or
   * config.noCommand for a single source).
   */
  noCommand?: boolean;
};

/**
 * Result of parseSources(): the options are distributed per source index.
 */
export type MultiParseResult = {
  /**
   * Parsed options, indexed like the sources passed to parseSources()
   */
  options: Obj[];
  /**
   * true if "--help" / "-h" is in the parsed args
   */
  help: boolean;
  command?: string;
  commandArgs: (string | number)[];
};

/**
 * Options of parseSources()
 */
export type ParseSourcesConfig = {
  /**
   * Args to parse, default: getArgs(config)
   */
  args?: string[];
  /**
   * Force the stopEarly parse option, default: false
   */
  stopEarly?: boolean;
  /**
   * Read the env variables in parseSources(), default: true
   */
  readEnv?: boolean;
};

type MergedParseOptions = {
  negatable: string[];
  string: string[];
  boolean: string[];
  collect: string[];
  default: Obj;
  alias: Record<string, string[]>;
  stopEarly: boolean;
  /**
   * Name of the field => index of the source that owns it. If several sources
   * define the same field name, the deepest one wins.
   */
  owners: Map<string, number>;
};

function getMergedParseOptions(
  sources: ParseSource[],
  stopEarly: boolean,
): MergedParseOptions {
  const owners = new Map<string, number>();
  for (let index = 0; index < sources.length; index++) {
    for (const name of Object.keys(sources[index].metadata.fields)) {
      owners.set(name, index);
    }
  }

  const stringProp: string[] = [];
  const arrayProp: string[] = [];
  const booleanProp: string[] = [];
  const defaultValues: Obj = {};
  const alias: Record<string, string[]> = { help: ["h"] };
  const negatable: string[] = [];

  for (const [name, index] of owners) {
    const { obj, metadata } = sources[index];
    const field = metadata.fields[name];
    alias[name] = [...(field?.alias ?? [])];
    const kebabCase = toKebabCase(name);
    if (name !== kebabCase) {
      alias[name].push(kebabCase);
    }
    if (field?.negatable) {
      negatable.push(name);
    }
    switch (typeof obj[name]) {
      case "boolean":
        booleanProp.push(name);
        defaultValues[name] = obj[name];
        break;
      case "string":
        stringProp.push(name);
        break;
      case "object":
        if (Array.isArray(obj[name])) {
          arrayProp.push(name);
        }
    }
  }

  // ParseOptions from @std/cli/parse-args
  return {
    negatable,
    string: stringProp,
    boolean: booleanProp,
    collect: arrayProp,
    default: defaultValues,
    alias,
    stopEarly,
    owners,
  };
}

/**
 * Read the options from the environment variables of one metadata.
 */
export function getEnvOptions(
  metadata: Metadata<Obj>,
  config?: ClinferRunConfig,
): Obj {
  const options: Obj = {};
  if (
    !(config?.readEnvVars || Object.values(metadata.fields).some((f) => f?.env))
  ) {
    return options;
  }
  // deno-lint-ignore no-explicit-any
  const gt = globalThis as any;
  const env = gt["Deno"]?.env?.toObject?.() || gt["process"]?.env || {};
  for (const name of Object.keys(metadata.fields)) {
    const fieldMeta = metadata.fields[name];
    const envSetting = fieldMeta?.env;

    if (typeof envSetting === "string") {
      const val = env[envSetting];
      if (val !== undefined) {
        options[name] = val;
      }
    } else if (envSetting === true || config?.readEnvVars) {
      const screamingName = toSnakeCase(name).toUpperCase();
      const val = env[name] ?? env[screamingName];
      if (val !== undefined) {
        options[name] = val;
      }
    }
  }
  return options;
}

/**
 * Parse the args with the merged metadata of several command levels.
 *
 * The sources are ordered from the root command to the deepest subcommand, so
 * the options of a subcommand can be parsed at the same time as the options of
 * its parents. When two levels define the same field name, the deepest level
 * owns it.
 *
 * @param sources - objects/metadata to merge, root first
 * @param config - clinfer config
 * @param parseConfig - args to parse and parse flags
 * @returns the parsed options per source, and the command/command args
 */
export function parseSources(
  sources: ParseSource[],
  config?: ClinferRunConfig,
  parseConfig: ParseSourcesConfig = {},
): MultiParseResult {
  if (sources.length === 0) {
    throw new Error("parseSources() needs at least one source", {
      cause: { clinfer: true },
    });
  }
  const result: MultiParseResult = {
    options: sources.map((source) =>
      parseConfig.readEnv === false
        ? {}
        : getEnvOptions(source.metadata, config)
    ),
    help: false,
    commandArgs: [],
  };

  const args = parseConfig.args ?? getArgs(config);
  const stopEarly = parseConfig.stopEarly ?? false;
  const parseOptions = getMergedParseOptions(sources, stopEarly);
  const stdRes = stdParseArgs(args, parseOptions);
  const deepestIndex = sources.length - 1;
  const deepest = sources[deepestIndex];

  const aliasToName = new Map<string, string>();
  for (const [name, aliases] of Object.entries(parseOptions.alias)) {
    for (const alias of aliases) {
      if (!aliasToName.has(alias)) {
        aliasToName.set(alias, name);
      }
    }
  }

  for (const key of Object.keys(stdRes)) {
    if (key === "_") {
      continue;
    }
    const name = aliasToName.get(key) ?? key;
    if (
      Object.hasOwn(parseOptions.default, name) &&
      parseOptions.default[name] === stdRes[key]
    ) {
      delete stdRes[key];
    }
  }

  const noCommand = deepest.noCommand !== undefined
    ? deepest.noCommand
    : (config?.noCommand && sources.length === 1) ||
      !!deepest.metadata.noCommand;
  const configEnabled = !!config?.configCli || !!deepest.metadata.jsonConfig;
  const fields = new Set(parseOptions.owners.keys());
  const aliases = new Set(Object.values(parseOptions.alias).flat());

  for (const [key, value] of Object.entries(stdRes)) {
    if (key === "_") {
      const positionals = value as (string | number)[];
      if (noCommand) {
        result.command = deepest.metadata.defaultCommand ?? "main";
        result.commandArgs = positionals;
      } else if (positionals.length > 0) {
        result.command = positionals[0].toString();
        result.commandArgs = positionals.slice(1);
      }
    } else if (key === "help" || aliasToName.get(key) === "help") {
      result.help = true;
    } else if (key === "config" && configEnabled) {
      result.options[deepestIndex].config = value;
    } else if (fields.has(key) || aliases.has(key)) {
      const name = aliasToName.get(key) ?? key;
      const owner = parseOptions.owners.get(name);
      if (owner !== undefined) {
        result.options[owner][name] = value;
      }
    } else {
      throw new Error(`The option "${key}" doesn't exist`, {
        cause: { clinfer: true },
      });
    }
  }
  return result;
}

function isPlainObject(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Merge two values of the same option parsed in two args segments.
 * Arrays are concatenated and objects are deep-merged, other values are
 * overwritten by the last one.
 */
export function mergeOptionValue(previous: unknown, next: unknown): unknown {
  if (Array.isArray(previous) && Array.isArray(next)) {
    return [...previous, ...next];
  }
  if (isPlainObject(previous) && isPlainObject(next)) {
    const merged: Obj = { ...previous };
    for (const [key, value] of Object.entries(next)) {
      merged[key] = Object.hasOwn(merged, key)
        ? mergeOptionValue(merged[key], value)
        : value;
    }
    return merged;
  }
  return next;
}

/**
 * Merge the options parsed in an args segment into the accumulated options.
 */
export function mergeOptions(target: Obj, source: Obj) {
  for (const [key, value] of Object.entries(source)) {
    target[key] = Object.hasOwn(target, key)
      ? mergeOptionValue(target[key], value)
      : value;
  }
}

/**
 * parse config?.args, or Deno arguments (Deno.args) or Node arguments (process.argv.slice(2))
 *
 * @param obj to analyze
 * @param metadata - clinfer metadata
 * @param config - to use to parse
 * @returns the parse result
 */
export function parseArgs<O extends Obj>(
  obj: O,
  metadata: Metadata<O>,
  config?: ClinferRunConfig,
): ParseResult {
  const multiResult = parseSources([{ obj, metadata }], config);
  const options = multiResult.options[0] as ParseResult["options"];
  if (multiResult.help) {
    options.help = true;
  }
  return {
    options,
    command: multiResult.command,
    commandArgs: multiResult.commandArgs,
  };
}

export function fillFields<O extends Obj>(
  parseResult: ParseResult,
  obj: Obj,
  metadata: Metadata<O>,
  config?: ClinferRunConfig,
) {
  const aliasNames = Object.entries(metadata.fields)
    .flatMap(([, v]) => v?.alias);
  const fields = Object.keys(metadata.fields);

  for (const option of getFieldNames(parseResult.options) as string[]) {
    if (fields.includes(option)) {
      if (metadata.isModule) {
        obj[`_set_${option}`](parseResult.options[option]);
      } else {
        obj[option] = parseResult.options[option];
      }
    } else if (fields.includes(toSnakeCase(option))) {
      if (metadata.isModule) {
        obj[`_set_${toSnakeCase(option)}`](parseResult.options[option]);
      } else {
        obj[toSnakeCase(option)] = parseResult.options[option];
      }
    } else if (
      !aliasNames.includes(option) &&
      (option !== "config" || !(config?.configCli || metadata.jsonConfig))
    ) {
      throw new Error(`The option "${option}" doesn't exist`, {
        cause: { clinfer: true },
      });
    }
  }
}

// use globalThis instead of Deno/process to be compatible with Node & Deno
export function getArgs(config?: ClinferRunConfig): string[] {
  // deno-lint-ignore no-explicit-any
  const gt = globalThis as any;
  return config?.args || gt["Deno"]?.args || gt["process"]?.argv.slice(2) || [];
}

export function convertCommandArg(v: string | number) {
  switch (true) {
    case v === "true":
      return true;
    case v === "false":
      return false;
    case typeof v === "string" &&
      !isNaN(Number(v)) &&
      !isNaN(parseFloat(v)):
      return parseFloat(v);
    default:
      return v;
  }
}

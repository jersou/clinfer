import { bgGreen, bgRed, bgYellow, bold } from "@std/fmt/colors";
import { genHelp } from "./help.ts";
import {
  convertCommandArg,
  fillFields,
  getArgs,
  getEnvOptions,
  mergeOptions,
  type MultiParseResult,
  type ParseResult,
  type ParseSource,
  parseSources,
} from "./parse_args.ts";
import { runCommand } from "./command.ts";
import { getClinferMetadata, type Metadata } from "./metadata.ts";
import { loadConfig } from "./load_config.ts";
import type {
  ClinferError,
  ClinferResult,
  ClinferRunConfig,
  Obj,
} from "./types.ts";
import { getFieldNames, getMethodNames } from "./reflect.ts";
import { appendFileSync } from "node:fs";
import readline from "node:readline/promises";
import path from "node:path";

/**
 * Run the command of obj depending on the Deno/Node script arguments
 * @param objOrClass class or object to parse by clinfer (the class will be instantiated)
 * @param config - of clinfer
 */
export async function clinfer<O extends Obj>(
  objOrClass: O | { new (): O },
  config: ClinferRunConfig = {},
): Promise<unknown> {
  let res;
  try {
    res = await clinferParse(objOrClass, config);
  } catch (e) {
    if (
      (e as ClinferError).cause?.clinfer &&
      (e as ClinferError).cause?.relaunchAfterUpdate
    ) {
      return;
    } else {
      throw e;
    }
  }

  if (res && (!config?.meta || config?.meta.main)) {
    try {
      return runCommand<O>(res);
      // deno-lint-ignore no-explicit-any
    } catch (e: any) {
      if (e.cause?.clinfer || config?.printHelpOnError) {
        console.error(bgRed(bold("An error occurred ! The help :")));
        console.error(res.help);
        console.error();
        console.error(bgRed(bold("The error :")));
      }
      throw e;
    }
  }
}

/**
 * One command level of the parsed command chain.
 */
type ChainLevel = {
  obj: Obj;
  metadata: Metadata<Obj>;
  /**
   * Raw args of this level (the args after the parent subcommand).
   */
  args: string[];
  /**
   * Help of this level.
   */
  help: string;
  /**
   * Parse result of the args segment of this level.
   */
  parseResult: MultiParseResult;
  /**
   * Command of this level: the subcommand property name for a subcommand level,
   * or the method name for the leaf level.
   */
  command: string;
  /**
   * Name of the subcommand property in obj (only for a subcommand level).
   */
  subcommandName?: string;
  /**
   * true if this level has no command (all positional args go to the method).
   */
  noCommand: boolean;
};

/**
 * Data needed to build the nested ClinferResult of a command level.
 */
type ResultLevel = {
  obj: Obj;
  command: string;
  commandArgs: (string | number)[];
  help: string;
  args: string[];
  subcommandName?: string;
};

type ParseContext = {
  /**
   * Help of the last parsed level, to print if an error occurs.
   */
  help: string;
};

function toResultLevel(level: ChainLevel): ResultLevel {
  return {
    obj: level.obj,
    command: level.subcommandName ?? level.command,
    commandArgs: level.parseResult.commandArgs,
    help: level.help,
    args: level.args,
    subcommandName: level.subcommandName,
  };
}

function buildResultChain(
  levels: ResultLevel[],
  config: ClinferRunConfig,
): ClinferResult<Obj> {
  let result: ClinferResult<Obj> | undefined;
  for (let index = levels.length - 1; index >= 0; index--) {
    const level = levels[index];
    const isLeaf = index === levels.length - 1;
    const levelConfig = index === 0 ? config : { ...config, args: level.args };
    if (isLeaf) {
      const commandArgs = config?.dontConvertCmdArgs
        ? level.commandArgs
        : level.commandArgs.map(convertCommandArg);
      result = {
        obj: level.obj,
        command: level.command,
        commandArgs,
        config: levelConfig,
        help: level.help,
      };
    } else {
      result = {
        obj: level.obj,
        command: level.subcommandName ?? level.command,
        commandArgs: [],
        config: levelConfig,
        help: level.help,
        subcommand: result,
      };
    }
  }
  return result!;
}

function buildHelpChain(
  levels: ChainLevel[],
  obj: Obj,
  help: string,
  args: string[],
  config: ClinferRunConfig,
): ClinferResult<Obj> {
  const resultLevels = levels.map(toResultLevel);
  resultLevels.push({
    obj,
    command: "--help",
    commandArgs: [],
    help,
    args,
  });
  return buildResultChain(resultLevels, config);
}

/**
 * Build the args passed to a subcommand, keeping the "--" marker of the
 * current level.
 *
 * @std/cli/parse-args removes the "--" marker and appends the following args
 * to the positional args, so it must be re-inserted to avoid parsing these raw
 * args as options at the subcommand level.
 */
function getSubcommandArgs(
  args: string[],
  commandArgs: (string | number)[],
): string[] {
  const childArgs = commandArgs.map((arg) => arg.toString());
  const dashIndex = args.indexOf("--");
  if (dashIndex === -1) {
    return childArgs;
  }
  const afterDash = args.slice(dashIndex + 1);
  if (afterDash.length === 0) {
    return childArgs;
  }
  const rawStart = childArgs.length - afterDash.length;
  if (
    rawStart >= 0 &&
    afterDash.every((arg, index) => childArgs[rawStart + index] === arg)
  ) {
    return [
      ...childArgs.slice(0, rawStart),
      "--",
      ...afterDash,
    ];
  }
  return childArgs;
}

/**
 * A level with no command if only one command exists (like the historical
 * behavior applied by clinferParse to the root object).
 */
function isSingleCommand(metadata: Metadata<Obj>) {
  return Object.keys(metadata.methods).length + metadata.subcommands.length <=
    1;
}

/**
 * Parse the command chain, re-parsing the args of each level with the merged
 * metadata of the level and of its parents.
 *
 * This allows a parent option to be written after its subcommand:
 *   tool -c xx=yyy sub
 *   tool sub -c xx=yyy
 */
function parseCommandChain(
  rootObj: Obj,
  rootMetadata: Metadata<Obj>,
  config: ClinferRunConfig,
  context: ParseContext,
): ClinferResult<Obj> {
  const levels: ChainLevel[] = [];
  let obj = rootObj;
  let metadata = rootMetadata;
  let noCommand = !!config.noCommand || !!metadata.noCommand;
  let args = getArgs(config).map((arg) => arg.toString());

  while (true) {
    const sources: ParseSource[] = [
      ...levels.map((level) => ({
        obj: level.obj,
        metadata: level.metadata,
        noCommand: level.noCommand,
      })),
      { obj, metadata, noCommand },
    ];
    const levelHelp = genHelp(obj, metadata, {
      ...config,
      noCommand,
    });
    context.help = levelHelp;

    // Parse the args of this level (and of its parents) up to the next command.
    // The parent options are known here, so they can be parsed even after the
    // command of a subcommand.
    const discovery = parseSources(sources, config, {
      args,
      stopEarly: true,
      readEnv: false,
    });

    if (discovery.help) {
      return buildHelpChain(levels, obj, levelHelp, args, config);
    }

    const command = discovery.command ?? metadata.defaultCommand;
    if (!command) {
      throw new Error(`no method defined or no "main" method`, {
        cause: { clinfer: true },
      });
    }

    if (metadata.subcommands.includes(command)) {
      const subCommandName = obj[`\$${command}`] ? `\$${command}` : command;
      const subcommandObj = typeof obj[subCommandName] === "function"
        ? new obj[subCommandName]()
        : obj[subCommandName];
      subcommandObj._clinfer_parent = obj;
      levels.push({
        obj,
        metadata,
        args,
        help: levelHelp,
        parseResult: discovery,
        command: subCommandName,
        subcommandName: subCommandName,
        noCommand,
      });
      obj = subcommandObj;
      metadata = getClinferMetadata(subcommandObj);
      noCommand = isSingleCommand(metadata) || !!metadata.noCommand;
      args = getSubcommandArgs(args, discovery.commandArgs);
      continue;
    }

    // Leaf command: parse its args again, this time without stopping at the
    // first positional argument, so the options can be written after it.
    const finalParse = parseSources(sources, config, {
      args,
      stopEarly: false,
      readEnv: false,
    });

    if (finalParse.help) {
      return buildHelpChain(levels, obj, levelHelp, args, config);
    }

    const finalCommand = finalParse.command ?? metadata.defaultCommand;
    if (!finalCommand) {
      throw new Error(`no method defined or no "main" method`, {
        cause: { clinfer: true },
      });
    }
    if (
      !Object.hasOwn(metadata.methods, finalCommand) &&
      !getMethodNames(obj).includes(finalCommand) // allow exec of private methods
    ) {
      throw new Error(`The command "${finalCommand}" doesn't exist`, {
        cause: { clinfer: true },
      });
    }

    levels.push({
      obj,
      metadata,
      args,
      help: levelHelp,
      parseResult: finalParse,
      command: finalCommand,
      noCommand,
    });
    break;
  }

  // Merge the options of all the parsed segments, then fill each level.
  const optionsByLevel = levels.map((level) =>
    getEnvOptions(level.metadata, config)
  );
  for (const level of levels) {
    level.parseResult.options.forEach((options, index) => {
      if (optionsByLevel[index]) {
        mergeOptions(optionsByLevel[index], options);
      }
    });
  }

  for (let index = 0; index < levels.length; index++) {
    const level = levels[index];
    const options = optionsByLevel[index];
    const parseResult: ParseResult = {
      options: options as ParseResult["options"],
      commandArgs: [],
    };
    if (config?.configCli || level.metadata.jsonConfig) {
      if (Object.keys(options).includes("config")) {
        loadConfig(parseResult, level.obj);
      } else {
        level.obj.config = undefined;
      }
    }
    fillFields(parseResult, level.obj, level.metadata, config);
  }

  return buildResultChain(levels.map(toResultLevel), config);
}

/**
 * Return the parsing result of obj and the Deno/Node script arguments
 * @param objOrClass class or object to parse by clinfer (the class will be instantiated)
 * @param config - of clinfer
 */
export async function clinferParse<O extends Obj & { config?: string }>(
  objOrClass: O | { new (): O },
  config: ClinferRunConfig = {},
): Promise<ClinferResult<O>> {
  const obj = await getObj(objOrClass);
  const isImportMetaObj = isImportMeta(objOrClass);
  if (isImportMetaObj && !config.meta) {
    config.meta = objOrClass as unknown as ImportMeta;
  }
  const metadata = getClinferMetadata(obj, isImportMetaObj);
  if (
    (typeof objOrClass === "function" && !isConstructor(objOrClass)) || // if simple function
    Object.keys(metadata.methods).length + metadata.subcommands.length <= 1 // if only one command
  ) {
    config.noCommand = true;
  }
  const context: ParseContext = {
    help: genHelp(obj, metadata, config),
  };
  try {
    return parseCommandChain(obj, metadata, config, context) as ClinferResult<
      O
    >;
  } catch (e: unknown | ClinferError) {
    if ((e as ClinferError).cause?.clinfer || config?.printHelpOnError) {
      console.error(bgRed(bold("An error occurred ! The help :")));
      console.error(
        `${context.help}\n${bgRed(bold("The error :"))}`,
      );
    }
    throw e;
  }
}

function isImportMeta(obj: Obj) {
  return (
    typeof obj === "object" &&
    obj !== null &&
    Object.getPrototypeOf(obj) === null &&
    "url" in obj
  );
}

async function handleMissingEsmSetter(
  meta: ImportMeta,
  missingSetters: string[],
) {
  const typescript = meta.filename!.toLowerCase().endsWith(".ts");
  const setters = missingSetters.map((field) =>
    typescript
      ? `export const _set_${field} = (v: typeof ${field}) => (${field} = v);`
      : `export const _set_${field} = (v) => (${field} = v);`
  );

  const msg = [
    `This module contains exported variables without 'clinfer' setters : ${
      missingSetters.join(
        ", ",
      )
    }.`,
    `It's necessary for clinfer to process options (= exported var/let) due to ESM security limitations.`,
    `You must append these lines to "${path.basename(meta.filename!)}" :`,
    `${setters.map((s) => `    ${s}`).join("\n")}`,
    bold(
      `Do you want me to append this lines at the end of "${meta.filename}" now ?`,
    ),
  ];

  const userResp = await confirmDefaultTrue(bgYellow(msg.join("\n")));
  if (userResp) {
    const newCode = ["", "// clinfer setters for options", ...setters].join(
      "\n",
    );
    appendFileSync(meta.filename!, newCode);
    console.log(bgGreen(`File updated !`));
    console.log(bgYellow(`You must relaunch your command !`));
    throw new Error("file updated, relaunch !", {
      cause: { clinfer: true, relaunchAfterUpdate: true },
    });
  } else {
    console.log(bgYellow(`Ignore these missing setters...`));
  }
}

// deno-lint-ignore no-explicit-any
function isConstructor(fn: any) {
  if (typeof fn !== "function") {
    return false;
  }
  try {
    Reflect.construct(String, [], fn);
    if (fn.toString().startsWith("class ")) {
      return true;
    }
  } catch (_) {
    return false;
  }
}

async function getObj<O extends Obj & { config?: string }>(
  objOrClass: O | { new (): O },
) {
  if (isImportMeta(objOrClass)) {
    const meta = objOrClass as unknown as ImportMeta;
    const module = await import(meta.url);
    const obj = Object.create(
      Object.prototype,
      Object.getOwnPropertyDescriptors(module),
    );
    const allMethods = getMethodNames(obj);
    const fields = getFieldNames(obj) as string[];
    const missingSetters = fields.filter(
      (field) => !allMethods.includes(`_set_${field}`),
    );

    if (missingSetters.length) {
      await handleMissingEsmSetter(meta, missingSetters);
    }
    return obj;
  } else if (Object.prototype.toString.call(objOrClass) === "[object Module]") {
    return Object.create(
      Object.prototype,
      Object.getOwnPropertyDescriptors(objOrClass),
    );
  } else if (typeof objOrClass === "function") {
    if (isConstructor(objOrClass)) {
      return new objOrClass();
    } else {
      return { tool: objOrClass };
    }
  } else {
    return objOrClass;
  }
}

async function confirmDefaultTrue(message: string): Promise<boolean> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
  });
  const answer = await rl.question(`${message} [Y/n] `);
  rl.close();
  if (answer === null) {
    return true;
  } else {
    const input = answer.trim().toLowerCase();
    return !input.startsWith("n");
  }
}

import { assert, assertEquals, assertRejects } from "@std/assert";
import { clinfer, clinferParse } from "./clinfer_parser.ts";
import { help, hidden, noCommand, subcommand } from "./decorators.ts";
import { genHelp } from "./help.ts";
import { Tool } from "./test_data.test.ts";
import { getClinferMetadata } from "./metadata.ts";
import { stripAnsiCode } from "@std/fmt/colors";
import type { Obj } from "./types.ts";

Deno.test("clinfer", async () => {
  const result = await clinfer(new Tool(), {
    args: [
      "--opt2=false",
      "--opt3=qsdf",
      "--opt-snake-case=123",
      "--opt-camel-case=456",
      "down",
      "true",
      "12s",
    ],
  });
  const expected = `down force=true timeout=12s
    opt1=123
    opt2=false
    opt3=qsdf
    opt_snake_case=123
    optCamelCase=456`;
  assertEquals(result, expected);
});

Deno.test("clinfer help", async () => {
  const result = await clinfer(new Tool(), {
    args: ["--help"],
  });
  const tool = new Tool();
  const metadata = getClinferMetadata(tool);
  const expected = genHelp(tool, metadata);
  assertEquals(result, expected);
});

Deno.test("clinferParse", async () => {
  const result = await clinferParse(Tool, {
    args: ["--opt1=78", "down", "true"],
  });
  assertEquals(result.command, "down");
  assertEquals(result.commandArgs, [true]);
});

Deno.test({
  name: "subcommand",
  async fn() {
    @noCommand()
    class Branch {
      delete = false;

      main(branchname: string) {
        console.log("main branch command", this, { branchname });
        return { branch: this, branchname };
      }
    }
    class ToolWithSubcommand {
      gitDir = ".";
      @subcommand()
      branch = Branch;

      @subcommand()
      commit = {
        _no_command: true,
        all: false,
        message: "",
        main() {
          console.log("main commit command", this);
          return this;
        },
      };

      main() {
        console.log("main command", this);
        return this;
      }
    }
    const result = (await clinfer(ToolWithSubcommand, {
      args: ["--git-dir=/tmp", "branch", "--delete", "foo"],
    })) as Obj;
    assertEquals(result.branch._clinfer_parent.gitDir, "/tmp");
    assertEquals(result.branch.delete, true);
    assertEquals(result.branchname, "foo");

    const result2 = (await clinfer(ToolWithSubcommand, {
      args: ["--git-dir=/tmp", "commit", "--all", "--message", "bar"],
    })) as Obj;
    assertEquals(result2._clinfer_parent.gitDir, "/tmp");
    assertEquals(result2.all, true);
    assertEquals(result2.message, "bar");
  },
});

Deno.test({
  name: "options after subcommand",
  async fn() {
    @noCommand()
    class Branch {
      delete = false;
      _clinfer_parent?: Obj;

      main(branchname: string) {
        return {
          delete: this.delete,
          branchname,
          gitDir: this._clinfer_parent?.gitDir,
        };
      }
    }
    class ToolWithSubcommand {
      gitDir = ".";
      _gitDir_alias = "c";
      @subcommand()
      branch = Branch;

      main() {}
    }

    // parent option after the subcommand
    const result = await clinfer(ToolWithSubcommand, {
      args: ["branch", "--delete", "foo", "--git-dir", "/tmp"],
      dontPrintResult: true,
    }) as Obj;
    assertEquals(result.delete, true);
    assertEquals(result.branchname, "foo");
    assertEquals(result.gitDir, "/tmp");

    // parent option before the subcommand
    const result2 = await clinfer(ToolWithSubcommand, {
      args: ["--git-dir=/tmp", "branch", "--delete", "foo"],
      dontPrintResult: true,
    }) as Obj;
    assertEquals(result2.delete, true);
    assertEquals(result2.branchname, "foo");
    assertEquals(result2.gitDir, "/tmp");

    // subcommand option after a positional argument
    const result3 = await clinfer(ToolWithSubcommand, {
      args: ["branch", "foo", "--delete"],
      dontPrintResult: true,
    }) as Obj;
    assertEquals(result3.delete, true);
    assertEquals(result3.branchname, "foo");
    assertEquals(result3.gitDir, ".");

    // parent option alias after the subcommand
    const result4 = await clinfer(ToolWithSubcommand, {
      args: ["branch", "--delete", "foo", "-c", "/tmp"],
      dontPrintResult: true,
    }) as Obj;
    assertEquals(result4.delete, true);
    assertEquals(result4.branchname, "foo");
    assertEquals(result4.gitDir, "/tmp");
  },
});

Deno.test({
  name: "options at each subcommand level",
  async fn() {
    class Pod {
      podOpt = 2;
      _clinfer_parent?: Obj;

      main(podName: string) {
        return {
          podOpt: this.podOpt,
          podName,
          podParent: this._clinfer_parent,
        };
      }
    }
    class Get {
      watch = false;
      _clinfer_parent?: Obj;
      @subcommand()
      pod = Pod;

      main() {}
    }
    class Kubectl {
      v = 1;
      token = "";
      @subcommand()
      get = Get;

      main() {}
    }

    const result = await clinfer(Kubectl, {
      args: ["get", "pod", "pod1", "--pod-opt", "546", "--watch", "--v=77"],
      dontPrintResult: true,
    }) as Obj;
    assertEquals(result.podOpt, 546);
    assertEquals(result.podName, "pod1");
    assertEquals(result.podParent.watch, true);
    assertEquals(result.podParent._clinfer_parent.v, 77);
    assertEquals(result.podParent._clinfer_parent.token, "");

    // historical order: options before the next subcommand
    const result2 = await clinfer(Kubectl, {
      args: ["-v=77", "--token=123", "get", "--watch=true", "pod", "pod1"],
      dontPrintResult: true,
    }) as Obj;
    assertEquals(result2.podName, "pod1");
    assertEquals(result2.podOpt, 2);
    assertEquals(result2.podParent.watch, true);
    assertEquals(result2.podParent._clinfer_parent.v, 77);
    assertEquals(result2.podParent._clinfer_parent.token, "123");
  },
});

Deno.test({
  name: "subcommand option before and after positional",
  async fn() {
    class Sub {
      flag = false;
      name = "";
      _clinfer_parent?: Obj;

      main(pos: string) {
        return { flag: this.flag, name: this.name, pos };
      }
    }
    class Tool {
      @subcommand()
      subcommand = Sub;

      main() {}
    }

    const result = await clinfer(Tool, {
      args: ["subcommand", "--flag", "pos", "--name=value"],
      dontPrintResult: true,
    }) as Obj;
    assertEquals(result.flag, true);
    assertEquals(result.name, "value");
    assertEquals(result.pos, "pos");

    // "--" keeps the following args raw, even through a subcommand
    const result2 = await clinferParse(Tool, {
      args: ["subcommand", "--flag", "pos", "--", "--name=value"],
    });
    assertEquals(result2.subcommand?.commandArgs, ["pos", "--name=value"]);
  },
});

Deno.test({
  name: "array and object options around a subcommand",
  async fn() {
    class Tool {
      arr: string[] = [];
      ac: Obj = {};
      @subcommand()
      sub = {
        main() {},
      };

      main() {}
    }

    const result = await clinferParse(Tool, {
      args: [
        "--arr=a",
        "--ac.bb",
        "aa",
        "sub",
        "--arr=b",
        "--ac.dd.ee",
        "v",
      ],
    });
    assertEquals(result.obj.arr, ["a", "b"]);
    assertEquals(result.obj.ac, { bb: "aa", dd: { ee: "v" } });
  },
});

Deno.test({
  name: "same option name in parent and subcommand",
  async fn() {
    @noCommand()
    class Sub {
      name = "child";

      main() {
        return this.name;
      }
    }
    class Tool {
      name = "parent";
      @subcommand()
      sub = Sub;

      main() {}
    }

    // before the subcommand: the parent option
    let result = await clinferParse(Tool, { args: ["--name=p", "sub"] });
    assertEquals(result.obj.name, "p");
    assertEquals(result.subcommand?.obj.name, "child");

    // after the subcommand: the subcommand option
    result = await clinferParse(Tool, { args: ["sub", "--name=c"] });
    assertEquals(result.obj.name, "parent");
    assertEquals(result.subcommand?.obj.name, "c");

    // both
    result = await clinferParse(Tool, {
      args: ["--name=p", "sub", "--name=c"],
    });
    assertEquals(result.obj.name, "p");
    assertEquals(result.subcommand?.obj.name, "c");
  },
});

Deno.test({
  name: "subcommand help",
  async fn() {
    @help("subcommand help")
    @noCommand()
    class Sub {
      delete = false;

      main() {}
    }
    class Tool {
      @subcommand()
      sub = Sub;

      main() {}
    }

    const result = await clinferParse(Tool, {
      args: ["sub", "--delete", "--help"],
    });
    assertEquals(result.command, "sub");
    assertEquals(result.subcommand?.command, "--help");
    assert(stripAnsiCode(result.subcommand!.help).includes("subcommand help"));
  },
});

Deno.test({
  name: "boolean true",
  async fn() {
    class Tool {
      dryRun = true;
      main() {}
    }

    const result = await clinferParse(Tool, {});
    assertEquals(result.obj.dryRun, true);
  },
});

Deno.test({
  name: "config file",
  async fn() {
    class ToolWithConfig {
      foo = "bar";
      b = true;
      dryRun = true;
      main() {}
    }

    const result = await clinferParse(ToolWithConfig, {
      args: ["--config", "src/test-data/test-config.json"],
      configCli: true,
    });
    assertEquals(result.obj.foo, "from-config");
    assertEquals(result.obj.dryRun, false);
    assertEquals(result.obj.b, true);
  },
});

Deno.test({
  name: "config json",
  async fn() {
    class ToolWithConfig {
      foo = "bar";
      main() {}
    }

    const result = await clinferParse(ToolWithConfig, {
      args: ["--config", `{"foo": "from-config"}`],
      configCli: true,
    });
    assertEquals(result.obj.foo, "from-config");
  },
});

Deno.test({
  name: "bad config file",
  fn() {
    class ToolWithConfig {
      foo = "bar";
      main() {}
    }
    assertRejects(() =>
      clinferParse(ToolWithConfig, {
        args: ["--config", "src/test-data/bad-config.json"],
        configCli: true,
      })
    );
  },
});

Deno.test({
  name: "bad config file wihout configCli",
  fn() {
    class ToolWithConfig {
      foo = "bar";
      main() {}
    }
    assertRejects(() =>
      clinferParse(ToolWithConfig, {
        args: ["--config", "src/test-data/test-config.json"],
        configCli: false,
      })
    );
  },
});

Deno.test({
  name: "throws on printHelpOnError",
  fn() {
    class ToolWithConfig {
      main() {
        throw new Error();
      }
    }
    assertRejects(() =>
      clinfer(ToolWithConfig, { args: [], printHelpOnError: true })
    );
  },
});

Deno.test({
  name: "throws on clinfer ",
  fn() {
    class ToolWithConfig {
      main() {
        throw new Error("", { cause: { clinfer: true } });
      }
    }
    assertRejects(() => clinfer(ToolWithConfig, { args: [] }));
  },
});

Deno.test({
  name: "no method defined",
  fn() {
    class ToolWithoutCmd {}
    assertRejects(() => clinfer(ToolWithoutCmd, { args: [] }));
  },
});

Deno.test({
  name: "The command doesn't exist",
  fn() {
    class ToolWithoutCmd {}
    assertRejects(() => clinfer(ToolWithoutCmd, { args: ["foo"] }));
  },
});

Deno.test("clinfer meta", async () => {
  const result = await clinfer(new Tool(), {
    args: ["--help"],
    meta: { main: true, url: "./test.ts", resolve: () => "" },
  }) as string;
  assert(stripAnsiCode(result).includes("Usage: ./test.ts [Options]"));
});

Deno.test("dontConvertCmdArgs", async () => {
  const result = await clinferParse(Tool, {
    args: ["--", "main", "123", "true", "foo"],
    dontConvertCmdArgs: true,
  });
  assertEquals(result.command, "main");
  assertEquals(result.commandArgs, ["123", "true", "foo"]);
  const result2 = await clinferParse(Tool, {
    args: ["--", "main", "123", "true", "foo"],
  });
  assertEquals(result2.command, "main");
  assertEquals(result2.commandArgs, [123, true, "foo"]);
});

Deno.test("extends", async () => {
  class Tool {
    retry = 2;
    @help("no changes mode")
    dryRun = false;
    @hidden()
    webUrl = "none";
    main() {
      console.log("main command", this);
    }
    @help("create and start")
    up() {
    }
    down() {
    }
  }

  class Child extends Tool {
    @help("opt-from-child")
    optFromChild = 123;
    _up_hidden = true;
    @help("from-child")
    fromChild() {
    }
  }
  const child = new Child();
  const result = await clinferParse(child, {});
  assertEquals(
    stripAnsiCode(result.help),
    `Usage: <script path> [Options] [--] [command [cmd args]]

Commands:
  main      [default]
  down
  fromChild from-child

Options:
 -h, --help           Show this help  [default: false]
     --retry                              [default: 2]
     --dry-run        no changes mode [default: false]
     --opt-from-child opt-from-child    [default: 123]`,
  );
});

Deno.test("options after a command", async () => {
  const result = await clinferParse(Tool, {
    args: ["down", "--opt3=xclkd", "true", "foo"],
  });
  assertEquals(result.command, "down");
  assertEquals(result.obj.opt3, "xclkd");
  assertEquals(result.commandArgs, [true, "foo"]);

  const result2 = await clinferParse(Tool, {
    args: ["--opt3=xclkd", "down", "true", "foo"],
  });
  assertEquals(result2.command, "down");
  assertEquals(result2.obj.opt3, "xclkd");
  assertEquals(result2.commandArgs, [true, "foo"]);

  const result3 = await clinferParse(Tool, {
    args: ["down", "true", "foo", "--opt3=xclkd"],
  });
  assertEquals(result3.command, "down");
  assertEquals(result3.obj.opt3, "xclkd");
  assertEquals(result3.commandArgs, [true, "foo"]);
});

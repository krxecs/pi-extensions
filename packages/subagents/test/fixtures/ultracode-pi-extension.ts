import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import subagents from "../../src/index.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];

export default function ultracodePiTestExtension(pi: ExtensionAPI) {
  const wrapped = new Proxy(pi, {
    get(target, property, receiver) {
      if (property === "registerCommand") {
        return (name: string, command: Command) => {
          if (name !== "ultracode") return target.registerCommand(name, command);

          return target.registerCommand(name, {
            ...command,
            handler: async (args, context) => {
              const continueAfterNotification = process.env.PI_TEST_CONTINUE_AFTER_NOTIFY === "1";
              let resolveNotification = () => {};
              const notification = new Promise<void>((resolve) => {
                resolveNotification = () => resolve();
              });
              const wrappedContext = new Proxy(context, {
                get(contextTarget, property, receiver) {
                  if (property !== "ui") return Reflect.get(contextTarget, property, receiver);
                  return new Proxy(contextTarget.ui, {
                    get(uiTarget, uiProperty, uiReceiver) {
                      if (uiProperty !== "notify") {
                        const value = Reflect.get(uiTarget, uiProperty, uiReceiver);
                        return typeof value === "function" ? value.bind(uiTarget) : value;
                      }
                      const notify = uiTarget.notify.bind(uiTarget);
                      return (...notifyArgs: Parameters<typeof uiTarget.notify>) => {
                        const result = notify(...notifyArgs);
                        const message = notifyArgs[0];
                        if (typeof message === "string") {
                          if (message.startsWith("Ultracode session mode is"))
                            resolveNotification();
                          try {
                            const envelope = JSON.parse(message.split("\n", 1)[0]);
                            if (
                              (envelope.action === "launch" && envelope.ok === false) ||
                              envelope.action === "status"
                            )
                              resolveNotification();
                          } catch {
                            // Ignore messages that are not workflow envelopes.
                          }
                        }
                        return result;
                      };
                    },
                  });
                },
              });
              await command.handler(args, wrappedContext);
              if (continueAfterNotification) {
                await notification;
                target.sendUserMessage("Finish the Pi command-routing integration test.");
              }
            },
          });
        };
      }

      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  subagents(wrapped);
}

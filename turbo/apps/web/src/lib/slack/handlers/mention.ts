import { eq, and } from "drizzle-orm";
import { slackInstallations } from "../../../db/schema/slack-installation";
import { slackUserLinks } from "../../../db/schema/slack-user-link";
import { slackBindings } from "../../../db/schema/slack-binding";
import { slackThreadSessions } from "../../../db/schema/slack-thread-session";
import { decryptCredentialValue } from "../../crypto/secrets-encryption";
import { env } from "../../../env";
import {
  createSlackClient,
  postMessage,
  extractMessageContent,
  fetchThreadContext,
  fetchChannelContext,
  formatContextForAgent,
  parseExplicitAgentSelection,
  buildLoginPromptMessage,
  buildErrorMessage,
  buildMarkdownMessage,
  buildWelcomeMessage,
  getSlackRedirectBaseUrl,
} from "../index";
import { routeToAgent, type RouteResult } from "../router";
import { runAgentForSlack } from "./run-agent";

interface MentionContext {
  workspaceId: string;
  channelId: string;
  userId: string;
  messageText: string;
  messageTs: string;
  threadTs?: string;
}

interface AgentBinding {
  id: string;
  agentName: string;
  description: string | null;
  composeId: string;
  enabled: boolean;
}

type RouteSuccess = { type: "success"; agentName: string; promptText: string };
type RouteFailure = { type: "failure"; error: string };
type RouteNotRequest = { type: "not_request" };
type RouteMessageResult = RouteSuccess | RouteFailure | RouteNotRequest;

type SlackClient = ReturnType<typeof createSlackClient>;

/**
 * Remove the thinking reaction from a message
 */
async function removeThinkingReaction(
  client: SlackClient,
  channelId: string,
  messageTs: string,
): Promise<void> {
  await client.reactions
    .remove({
      channel: channelId,
      timestamp: messageTs,
      name: "hourglass_flowing_sand",
    })
    .catch(() => {
      // Ignore errors when removing reaction
    });
}

/**
 * Fetch conversation context for the agent
 */
async function fetchConversationContext(
  client: SlackClient,
  channelId: string,
  threadTs: string | undefined,
  botUserId: string,
): Promise<string> {
  if (threadTs) {
    const messages = await fetchThreadContext(client, channelId, threadTs);
    return formatContextForAgent(messages, botUserId, "thread");
  }
  const messages = await fetchChannelContext(client, channelId, 10);
  return formatContextForAgent(messages, botUserId, "channel");
}

/**
 * Route message to the appropriate agent
 * Returns success with agent details, failure with error message, or not_request for greetings
 */
async function routeMessageToAgent(
  messageContent: string,
  bindings: AgentBinding[],
  context?: string,
): Promise<RouteMessageResult> {
  const explicitSelection = parseExplicitAgentSelection(messageContent);

  if (explicitSelection) {
    // Explicit agent selection: "use <agent> <message>"
    const matchingBinding = bindings.find(
      (b) =>
        b.agentName.toLowerCase() === explicitSelection.agentName.toLowerCase(),
    );
    if (!matchingBinding) {
      return {
        type: "failure",
        error: `Agent "${explicitSelection.agentName}" not found. Available agents: ${bindings.map((b) => b.agentName).join(", ")}`,
      };
    }
    return {
      type: "success",
      agentName: matchingBinding.agentName,
      promptText: explicitSelection.remainingMessage || messageContent,
    };
  }

  // Use the router (handles single agent, keyword matching, and LLM routing)
  const routeResult: RouteResult = await routeToAgent(
    messageContent,
    bindings.map((b) => ({
      agentName: b.agentName,
      description: b.description,
    })),
    context,
  );

  switch (routeResult.type) {
    case "matched":
      return {
        type: "success",
        agentName: routeResult.agentName,
        promptText: messageContent,
      };
    case "not_request":
      return { type: "not_request" };
    case "ambiguous": {
      const agentList = bindings
        .map(
          (b) => `• \`${b.agentName}\`: ${b.description ?? "No description"}`,
        )
        .join("\n");
      return {
        type: "failure",
        error: `I couldn't determine which agent to use. Please specify: \`@VM0 use <agent> <message>\`\n\nAvailable agents:\n${agentList}`,
      };
    }
  }
}

/**
 * Handle an app_mention event from Slack
 *
 * Flow:
 * 1. Get workspace installation and decrypt bot token
 * 2. Check if user is linked
 * 3. If not linked, post link message
 * 4. Get user's bindings
 * 5. If no bindings, prompt to add agent
 * 6. Add thinking reaction and post "Thinking..." message (early feedback)
 * 7. Route to agent (explicit or LLM)
 * 8. Update thinking message with agent name
 * 9. Find existing thread session (for session continuation)
 * 10. Fetch thread context
 * 11. Execute agent with session continuation
 * 12. Create thread session mapping (if new thread)
 * 13. Update thinking message with response
 * 14. Remove thinking reaction
 */
export async function handleAppMention(context: MentionContext): Promise<void> {
  const { SECRETS_ENCRYPTION_KEY } = env();

  try {
    // 1. Get workspace installation
    const [installation] = await globalThis.services.db
      .select()
      .from(slackInstallations)
      .where(eq(slackInstallations.slackWorkspaceId, context.workspaceId))
      .limit(1);

    if (!installation) {
      console.error(
        `Slack installation not found for workspace: ${context.workspaceId}`,
      );
      return;
    }

    // Decrypt bot token
    const botToken = decryptCredentialValue(
      installation.encryptedBotToken,
      SECRETS_ENCRYPTION_KEY,
    );
    const client = createSlackClient(botToken);
    const botUserId = installation.botUserId;

    // Thread timestamp for replies (use existing thread or start new one)
    const threadTs = context.threadTs ?? context.messageTs;

    // 2. Check if user is linked
    const [userLink] = await globalThis.services.db
      .select()
      .from(slackUserLinks)
      .where(
        and(
          eq(slackUserLinks.slackUserId, context.userId),
          eq(slackUserLinks.slackWorkspaceId, context.workspaceId),
        ),
      )
      .limit(1);

    if (!userLink) {
      // 3. User not logged in - post login message
      const loginUrl = buildLoginUrl(context.workspaceId, context.userId);
      await postMessage(client, context.channelId, "Please login first", {
        threadTs,
        blocks: buildLoginPromptMessage(loginUrl),
      });
      return;
    }

    // 4. Get user's bindings
    const bindings = await globalThis.services.db
      .select({
        id: slackBindings.id,
        agentName: slackBindings.agentName,
        description: slackBindings.description,
        composeId: slackBindings.composeId,
        enabled: slackBindings.enabled,
      })
      .from(slackBindings)
      .where(
        and(
          eq(slackBindings.slackUserLinkId, userLink.id),
          eq(slackBindings.enabled, true),
        ),
      );

    if (bindings.length === 0) {
      // 5. No bindings - prompt to add agent
      await postMessage(
        client,
        context.channelId,
        "You don't have any agents configured. Use `/vm0 agent add` to add one.",
        { threadTs },
      );
      return;
    }

    // 6. Add thinking reaction and post early "Thinking..." message
    const reactionAdded = await client.reactions
      .add({
        channel: context.channelId,
        timestamp: context.messageTs,
        name: "hourglass_flowing_sand",
      })
      .then(() => true)
      .catch(() => false);

    const thinkingTs = await postMessage(
      client,
      context.channelId,
      "Thinking...",
      {
        threadTs,
        blocks: [
          {
            type: "context",
            elements: [
              {
                type: "mrkdwn",
                text: `:hourglass_flowing_sand: *Thinking...*`,
              },
            ],
          },
        ],
      },
    );

    // Extract message content (remove bot mention)
    const messageContent = extractMessageContent(
      context.messageText,
      botUserId,
    );

    // Fetch Slack context early (needed for routing and agent execution)
    const formattedContext = await fetchConversationContext(
      client,
      context.channelId,
      context.threadTs,
      botUserId,
    );

    // 7. Route to agent (with context for LLM routing)
    const routeResult = await routeMessageToAgent(
      messageContent,
      bindings,
      formattedContext,
    );

    if (routeResult.type === "not_request") {
      // User is not requesting agent assistance (greeting, casual chat)
      if (thinkingTs) {
        await client.chat.update({
          channel: context.channelId,
          ts: thinkingTs,
          text: "Welcome to VM0!",
          blocks: buildWelcomeMessage(bindings),
        });
      }
      if (reactionAdded) {
        await removeThinkingReaction(
          client,
          context.channelId,
          context.messageTs,
        );
      }
      return;
    }

    if (routeResult.type === "failure") {
      // Update thinking message with error and cleanup
      if (thinkingTs) {
        await client.chat.update({
          channel: context.channelId,
          ts: thinkingTs,
          text: routeResult.error,
          blocks: buildErrorMessage(routeResult.error),
        });
      }
      if (reactionAdded) {
        await removeThinkingReaction(
          client,
          context.channelId,
          context.messageTs,
        );
      }
      return;
    }

    const { agentName: selectedAgentName, promptText } = routeResult;

    // 8. Update thinking message with selected agent
    if (thinkingTs) {
      await client.chat
        .update({
          channel: context.channelId,
          ts: thinkingTs,
          text: `Thinking... (using ${selectedAgentName})`,
          blocks: [
            {
              type: "context",
              elements: [
                {
                  type: "mrkdwn",
                  text: `:hourglass_flowing_sand: *Thinking...* (using \`${selectedAgentName}\`)`,
                },
              ],
            },
          ],
        })
        .catch(() => {});
    }

    // Get the selected binding
    const selectedBinding = bindings.find(
      (b) => b.agentName === selectedAgentName,
    )!;

    // 9. Find existing thread session for this binding (if in a thread)
    let existingSessionId: string | undefined;
    if (threadTs) {
      const [threadSession] = await globalThis.services.db
        .select({ agentSessionId: slackThreadSessions.agentSessionId })
        .from(slackThreadSessions)
        .where(
          and(
            eq(slackThreadSessions.slackBindingId, selectedBinding.id),
            eq(slackThreadSessions.slackChannelId, context.channelId),
            eq(slackThreadSessions.slackThreadTs, threadTs),
          ),
        )
        .limit(1);

      existingSessionId = threadSession?.agentSessionId;
    }

    // Context already fetched earlier for routing

    try {
      // 11. Execute agent with session continuation
      const { response: agentResponse, sessionId: newSessionId } =
        await runAgentForSlack({
          binding: selectedBinding,
          sessionId: existingSessionId,
          prompt: promptText,
          threadContext: formattedContext,
          userId: userLink.vm0UserId,
        });

      // 12. Create thread session mapping if this is a new thread (no existing session)
      if (threadTs && !existingSessionId && newSessionId) {
        await globalThis.services.db
          .insert(slackThreadSessions)
          .values({
            slackBindingId: selectedBinding.id,
            slackChannelId: context.channelId,
            slackThreadTs: threadTs,
            agentSessionId: newSessionId,
          })
          .onConflictDoNothing();
      }

      // 13. Update thinking message with actual response
      if (thinkingTs) {
        await client.chat.update({
          channel: context.channelId,
          ts: thinkingTs,
          text: agentResponse,
          blocks: buildMarkdownMessage(agentResponse),
        });
      } else {
        // Fallback: post new message if we don't have the thinking message ts
        await postMessage(client, context.channelId, agentResponse, {
          threadTs,
          blocks: buildMarkdownMessage(agentResponse),
        });
      }
    } finally {
      // 14. Remove thinking reaction
      if (reactionAdded) {
        await removeThinkingReaction(
          client,
          context.channelId,
          context.messageTs,
        );
      }
    }
  } catch (error) {
    console.error("Error handling app_mention:", error);
    // Don't throw - we don't want to retry
  }
}

/**
 * Build the login URL
 */
function buildLoginUrl(workspaceId: string, slackUserId: string): string {
  const baseUrl = getSlackRedirectBaseUrl();
  const params = new URLSearchParams({
    w: workspaceId,
    u: slackUserId,
  });
  return `${baseUrl}/slack/link?${params.toString()}`;
}

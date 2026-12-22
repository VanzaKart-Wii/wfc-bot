import { CacheType, ChatInputCommandInteraction, EmbedBuilder, MessageFlags, SlashCommandBuilder } from "discord.js";
import { getColor, getMiiImageURL, makeRequest, pidToFc, plural, resolvePidFromString, validateID, WiiLinkUser } from "../utils.js";
import { getConfig } from "../config.js";

const config = getConfig();
const leaderboardUrl = `http://${config.leaderboardServer}:${config.leaderboardPort}`;

interface Streak {
    profileId: number;
    currentStreak: number;
    bestStreak: number;
    playedToday: boolean;
    onVacation: boolean;
    vacationSince: string | null;
    lastActiveDay: string | null;
    restoresLeft: number;
    restoreCost: number;
    restoredStreak: number;
    today: string;
}

interface StreakActionResult {
    success: boolean;
    error: string | null;
    streak: Streak;
}

type Interaction = ChatInputCommandInteraction<CacheType>;

export default {
    modOnly: false,
    adminOnly: false,

    data: new SlashCommandBuilder()
        .setName("streak")
        .setDescription("Daily play streaks")
        .addSubcommand(sub => sub.setName("show")
            .setDescription("Show a player's streak")
            .addStringOption(option => option.setName("id")
                .setDescription("friend code or pid, defaults to your linked profile")))
        .addSubcommand(sub => sub.setName("top")
            .setDescription("Show the longest active streaks"))
        .addSubcommand(sub => sub.setName("restore")
            .setDescription("Fill in the missed days of your last broken streak, one monthly restore per day")
            .addStringOption(option => option.setName("id")
                .setDescription("your friend code or pid, needed only if you linked more than one profile")))
        .addSubcommand(sub => sub.setName("vacation")
            .setDescription("Freeze your streak while you are away")
            .addBooleanOption(option => option.setName("enabled")
                .setDescription("true to start the vacation, false to end it")
                .setRequired(true))
            .addStringOption(option => option.setName("id")
                .setDescription("your friend code or pid, needed only if you linked more than one profile"))),

    exec: async function(interaction: Interaction) {
        switch (interaction.options.getSubcommand()) {
        case "show":
            await show(interaction);
            break;
        case "top":
            await top(interaction);
            break;
        case "restore":
            await restore(interaction);
            break;
        case "vacation":
            await vacation(interaction);
            break;
        }
    }
};

async function show(interaction: Interaction) {
    await interaction.deferReply();

    const pid = await resolveTarget(interaction, false);
    if (pid == null)
        return;

    const response = await fetch(`${leaderboardUrl}/api/streak/${pid}`);
    if (response.status == 404) {
        await interaction.editReply({ content: `Friend code "${pidToFc(pid)}" has no races recorded yet.` });
        return;
    }

    if (!response.ok) {
        console.error(`Failed to get streak for ${pid}: ${response.status} ${await response.text()}`);
        await interaction.editReply({ content: `Failed to retrieve the streak: error ${response.status}` });
        return;
    }

    await interaction.editReply({ embeds: [streakEmbed(await response.json() as Streak)] });
}

async function top(interaction: Interaction) {
    await interaction.deferReply();

    const response = await fetch(`${leaderboardUrl}/api/streak/top?limit=10`);
    if (!response.ok) {
        console.error(`Failed to get top streaks: ${response.status} ${await response.text()}`);
        await interaction.editReply({ content: `Failed to retrieve the top streaks: error ${response.status}` });
        return;
    }

    const streaks = await response.json() as Streak[];
    const lines = streaks.map((s, i) =>
        `**${i + 1}.** \`${pidToFc(s.profileId)}\` — ${s.currentStreak} ${plural(s.currentStreak, "day")}${s.onVacation ? " 🏖️" : ""}`);

    await interaction.editReply({
        embeds: [
            new EmbedBuilder()
                .setColor(getColor())
                .setTitle("🔥 Longest active streaks")
                .setDescription(lines.length > 0 ? lines.join("\n") : "No active streaks.")
        ]
    });
}

async function restore(interaction: Interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const pid = await resolveTarget(interaction, true);
    if (pid == null)
        return;

    const result = await postAction(interaction, "/api/moderation/streak/restore", { pid: pid });
    if (!result)
        return;

    const streak = result.streak;
    if (result.success) {
        await interaction.editReply({
            content: `Streak restored to **${streak.currentStreak}** ${plural(streak.currentStreak, "day")}. `
                + `Restores left this month: ${streak.restoresLeft}.`
                + (streak.playedToday ? "" : " Play a race today to keep it going!")
        });
        return;
    }

    await interaction.editReply({ content: describeError(result.error, streak) });
}

async function vacation(interaction: Interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const pid = await resolveTarget(interaction, true);
    if (pid == null)
        return;

    const enabled = interaction.options.getBoolean("enabled", true);
    const result = await postAction(interaction, "/api/moderation/streak/vacation", { pid: pid, enabled: enabled });
    if (!result)
        return;

    const streak = result.streak;
    if (!result.success) {
        await interaction.editReply({ content: describeError(result.error, streak) });
        return;
    }

    await interaction.editReply({
        content: enabled
            ? `Vacation started. Your **${streak.currentStreak}**-day streak is frozen: it won't break, `
                + "but races won't extend it either. End it with `/streak vacation enabled:False`."
            : `Welcome back! Vacation ended, your streak is **${streak.currentStreak}** `
                + `${plural(streak.currentStreak, "day")}.`
                + (streak.playedToday ? "" : " Play a race today to keep it going!")
    });
}

/**
 * Resolves the profile a subcommand acts on. Without an id this is the caller's linked profile.
 * When ownProfileOnly is set, an explicit id must also be linked to the caller.
 */
async function resolveTarget(interaction: Interaction, ownProfileOnly: boolean): Promise<number | null> {
    const id = interaction.options.getString("id")?.trim();

    let pid: number | null = null;
    if (id) {
        const [valid, err] = validateID(id);
        if (!valid) {
            await interaction.editReply({ content: `Invalid friend code or pid "${id}": ${err}` });
            return null;
        }

        pid = resolvePidFromString(id);
        if (!ownProfileOnly)
            return pid;
    }

    const [success, res] = await makeRequest("/api/query", "POST", {
        secret: config.wfcSecret,
        discordID: interaction.user.id,
    });

    const linked = success && res.Users ? (res.Users as WiiLinkUser[]).map(u => u.ProfileId) : [];
    if (linked.length == 0) {
        await interaction.editReply({ content: "Your Discord account isn't linked to a profile yet. Use `/link` first." });
        return null;
    }

    if (pid != null) {
        if (linked.includes(pid))
            return pid;

        await interaction.editReply({ content: `Friend code "${pidToFc(pid)}" isn't linked to your Discord account.` });
        return null;
    }

    if (linked.length > 1) {
        await interaction.editReply({
            content: "You linked more than one profile, pick one with the `id` option: "
                + linked.map(p => `\`${pidToFc(p)}\``).join(", ")
        });
        return null;
    }

    return linked[0];
}

async function postAction(interaction: Interaction, route: string, body: object): Promise<StreakActionResult | null> {
    try {
        const response = await fetch(`${leaderboardUrl}${route}`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${config.wfcSecret}`
            },
            body: JSON.stringify(body)
        });

        if (response.status == 404) {
            await interaction.editReply({ content: "This profile has no races recorded yet." });
            return null;
        }

        if (!response.ok) {
            console.error(`Streak request ${route} failed: ${response.status} ${await response.text()}`);
            await interaction.editReply({ content: `Request failed: error ${response.status}` });
            return null;
        }

        return await response.json() as StreakActionResult;
    }
    catch (error) {
        console.error(`Error calling ${route}:`, error);
        await interaction.editReply({ content: "Request failed: network error" });
        return null;
    }
}

function describeError(error: string | null, streak: Streak) {
    switch (error) {
    case "on_vacation":
        return "Your streak is frozen for vacation. End the vacation first.";
    case "nothing_to_restore":
        return "There is nothing to restore: your streak isn't broken.";
    case "not_enough_restores":
        return `Restoring would fill in ${streak.restoreCost} missed ${plural(streak.restoreCost, "day")}, `
            + `but you only have ${streak.restoresLeft} ${plural(streak.restoresLeft, "restore")} left this month.`;
    case "already_on_vacation":
        return "You are already on vacation.";
    case "not_on_vacation":
        return "You are not on vacation.";
    case "streak_not_active":
        return streak.restoreCost > 0
            ? "Your streak is already broken, restore it with `/streak restore` before going on vacation."
            : "You have no active streak to freeze.";
    default:
        return `Request failed: ${error ?? "unknown error"}`;
    }
}

function streakEmbed(streak: Streak) {
    const fc = pidToFc(streak.profileId);

    let status: string;
    if (streak.onVacation)
        status = `🏖️ On vacation since ${streak.vacationSince}`;
    else if (streak.playedToday)
        status = "✅ Played today";
    else if (streak.currentStreak > 0)
        status = "⏳ Not played today yet";
    else
        status = "💔 Broken";

    const embed = new EmbedBuilder()
        .setColor(getColor())
        .setTitle(`🔥 Streak of ${fc}`)
        .setThumbnail(getMiiImageURL(fc))
        .addFields(
            { name: "Current", value: `${streak.currentStreak} ${plural(streak.currentStreak, "day")}`, inline: true },
            { name: "Best", value: `${streak.bestStreak} ${plural(streak.bestStreak, "day")}`, inline: true },
            { name: "Restores left", value: `${streak.restoresLeft}`, inline: true },
            { name: "Status", value: status }
        )
        .setFooter({ text: "Days roll over at midnight US Eastern time" });

    if (streak.restoreCost > 0) {
        embed.addFields({
            name: "Restorable",
            value: `${streak.restoreCost} missed ${plural(streak.restoreCost, "day")} → `
                + `${streak.restoredStreak} ${plural(streak.restoredStreak, "day")}`
                + (streak.restoreCost > streak.restoresLeft ? " (not enough restores)" : "")
        });
    }

    return embed;
}

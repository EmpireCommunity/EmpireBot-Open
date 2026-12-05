# Features

Status: planned, no code yet. This is the catalog of what EmpireBot-Open aims to provide. Phases and order are decided
later in the development plan.

- Every feature has a stable id (`F-nnn`). Ids are never reused; gaps are features that are not part of this project.
- All features are modules: a server turns each one on or off (see [business-rules.md](business-rules.md)).
- All features are available in Brazilian Portuguese and English (F-124).
- "Staff" means members with the roles the server owner configured.

## 1. Moderation and punishments

| Id | Feature | Description |
|---|---|---|
| F-001 | Ban and kick | Ban with a reason, temporary ban that expires by itself, or softban (deletes recent messages). Shows the reason of a ban. Quick punishment with a confirmation step. |
| F-002 | Mass ban or kick | Punish several members at once, useful after a raid. |
| F-003 | Mute and voice moderation | Timeout in text and voice for a set time; disconnect from a voice channel or block voice. |
| F-004 | Warnings with automatic punishment | Warning history per member. When warnings add up, the bot punishes by itself (mute, kick or ban). |
| F-005 | Member file for staff | Private staff notes and the history of names and nicknames of each member. |
| F-006 | Reason and notice to the punished | Mandatory reason, ready-made reasons to pick from and a DM to the punished member; optional public notice in a channel. |
| F-007 | Channel control | Bulk delete messages, recreate an empty channel (nuke), lock a channel, lock down the whole server, set slowmode. |
| F-008 | Votekick | Members vote to remove someone when no staff is online. |
| F-009 | Block a member from the bot | Stops a member who abuses commands from using the bot. |
| F-011 | Ban appeal | A banned person asks for review through a form and staff decide. |

## 2. Automod and protection

| Id | Feature | Description |
|---|---|---|
| F-012 | Anti-spam | Stops flooding, repeated messages and mass mentions. |
| F-013 | Anti-raid | Detects mass joins and suspicious names and acts on its own. |
| F-014 | Content filter | Blocks invites to other servers, links (with allowed channels), e-mail addresses and forbidden words. Can also watch specific links. |
| F-015 | Honeypot channel | Whoever writes in a trap channel is treated as a spam account. |

## 3. Logs and audit

| Id | Feature | Description |
|---|---|---|
| F-016 | Staff action record | Every punishment becomes a numbered case with author, reason and date. |
| F-017 | Message log | Records deleted and edited messages. |
| F-018 | Member and voice log | Records joins, leaves, nicknames, roles, bans and moves between voice channels. |
| F-019 | Server log | Records changes to channels, roles, invites, emojis, stickers, threads, events and boosts. Each type can have its own channel and be switched on or off. |

## 5. Joining, verification and welcome

| Id | Feature | Description |
|---|---|---|
| F-029 | Button verification | A new member sees the server only after confirming with a button; keeps automated accounts out. |
| F-030 | Welcome and farewell | Welcome message and image, rules, a greeting for first-time posters, and a farewell message. |
| F-031 | Automatic role on join | Gives a starting role to whoever joins. |
| F-032 | Applications | Application form for staff or events, reviewed in a staff channel. |

## 6. Roles

| Id | Feature | Description |
|---|---|---|
| F-033 | Self-assignable roles | Members pick roles by reaction, button, menu or command. Groups can be exclusive (one role at a time). |
| F-034 | Temporary role | A role that removes itself after a set time. |
| F-035 | Staff grants and removes roles | A quick command for staff to manage roles. |
| F-036 | Discord Linked Roles | A role appears when the member connects an external account that meets the requirement, using Discord's native feature. |

## 7. Levels, reputation, achievements and profile

| Id | Feature | Description |
|---|---|---|
| F-037 | XP by message and voice | Members earn XP by chatting and by staying in voice channels. |
| F-038 | Rank and level roles | Rank card, XP and message leaderboards; roles granted when a level is reached. |
| F-039 | XP rules | Level-up channel and message, multiplier and rate per role; XP blocked per member, role or channel. |
| F-040 | XP management by staff | Adjust XP, show history and import levels from other leveling bots (Mee6 and Amari). |
| F-041 | Give and bet XP | Members transfer XP to each other or bet part of it. |
| F-042 | Reputation | Members thank each other and collect reputation points. |
| F-043 | Titles for time in the community | Automatic titles for veterans. |
| F-044 | Achievements | Badges unlocked by actions and shown on the profile. |
| F-045 | Member profile | Profile with background, badges and an "about me"; marry and adopt, with letters. |

## 8. Economy and shop

A virtual coin that is never bought with money (see [business-rules.md](business-rules.md)).

| Id | Feature | Description |
|---|---|---|
| F-046 | Wallet | Balance, bank, statement and transfers; wealth leaderboard; staff can give and take coins. |
| F-047 | Earning coins | Daily and weekly rewards (higher per role); work, fish, mine and hunt. |
| F-048 | Shop and inventory | Items to buy and keep, a rotating daily shop, and roles for sale. |
| F-049 | Gambling games | Slots, crash, scratch card, guess the number, 1v1 coin flip and emoji fight. Virtual coin only. |
| F-051 | Raffles, auctions and event bets | Raffle, lottery, auction and pool with the virtual coin. |
| F-052 | Idle balance fee | A fee on those who hoard without using; "vacation mode" protects members who are away. |
| F-053 | Home broker | Fictional stocks with real market prices, bought with the virtual coin. |
| F-054 | Sticker album | Buy packs, paste, trade duplicates and complete the album. |

## 9. Giveaways, events and polls

| Id | Feature | Description |
|---|---|---|
| F-055 | Giveaways and drops | Timed giveaway with several winners (reroll, pause, edit, extra entries per role, templates); a drop where the first to click wins. |
| F-056 | Suggestions and voting channel | Suggestions with votes that staff accept or decline; a channel where the bot adds votes to every message. |
| F-057 | Polls | Questions with options and a deadline. |
| F-058 | Seasonal collection event | Gifts appear as reactions on messages; members collect them and compete on a leaderboard. |
| F-059 | Event queue | Members join a queue and staff call the next ones. |

## 10. Messages, announcements and custom commands

| Id | Feature | Description |
|---|---|---|
| F-060 | Embed builder | Build good-looking messages with title, colors and images, no code needed. |
| F-061 | Announcements and bot messages | Announcements also published to an announcement channel; the bot can speak in a channel, including through a webhook with its own name and avatar. |
| F-062 | Channel automation | A sticky message at the bottom of a channel and an automatic thread on every message. |
| F-063 | Starboard and quotes | Messages with many reactions, or quoted, go to a highlights channel. |
| F-064 | Custom commands and tags | Commands made by staff, with variables, random replies and shortcuts; ready-made texts and links. |
| F-065 | Automatic replies | The bot answers keywords and mentions of itself. |

## 11. Schedule and reminders

| Id | Feature | Description |
|---|---|---|
| F-066 | Reminders and personal alerts | Reminders, a to-do list and a DM alert when a message is posted in a chosen channel. |
| F-067 | Scheduled messages | Recurring messages in a channel and countdowns to events. |
| F-068 | Birthdays | Birthday registration with automatic congratulations. |

## 12. Invites

| Id | Feature | Description |
|---|---|---|
| F-071 | Invite tracking | Who invited whom, with a leaderboard and manual adjustment. |

## 13. Social networks and live streams

| Id | Feature | Description |
|---|---|---|
| F-073 | Live and video alerts | Twitch, YouTube and Kick, with clips. Filter by game and title, alert for a whole team, and a message that updates when the stream ends. |
| F-074 | Other network alerts | Reddit, RSS, X, Instagram, TikTok, Bluesky and Amino. |
| F-075 | Members register their own channel | Community creators register and the bot promotes their streams. |
| F-076 | Live role and actions | A "live" role while streaming (with filters) and actions triggered when someone goes live. |
| F-077 | Stream schedule becomes an event | The Twitch schedule shows up in Discord events. |

## 16. Fun and minigames

| Id | Feature | Description |
|---|---|---|
| F-096 | Quick minigames | 8ball, coin flip, rock-paper-scissors, choose and dice. |
| F-097 | Trivia | Questions and answers, with custom lists (including about games). |
| F-098 | Chat games | Counting, fast typing, would you rather, press the button, snake, surprise challenge, hunger-games style and musical chairs. |
| F-099 | Minesweeper and MadLibs | Text games; minesweeper can be worth coins. |
| F-100 | Group adventure | Members join an adventure together that gives or takes coins. |
| F-101 | Social interaction | Actions (hug, pat), ship between two members, "rate" and text effects. |
| F-102 | Memes, images and GIFs | Meme generators (including Brazilian ones) and random images or GIFs. |
| F-103 | Secret Santa | Draws the pairs and tells each person privately. |
| F-104 | Creature game | Catch creatures, build a team, send them on adventures and battle. |

## 18. Voice

| Id | Feature | Description |
|---|---|---|
| F-113 | Temporary voice rooms | Joining "Create room" makes a personal room that its owner can lock, rename and limit. |

## 19. AI

| Id | Feature | Description |
|---|---|---|
| F-115 | AI chat | Talk to an AI in Discord. Optional module: the host supplies their own API key and pays the provider; without a key the module stays off. |

## 20. Configuration, panel, languages and privacy

| Id | Feature | Description |
|---|---|---|
| F-117 | Permissions and cooldown | Who can use each command, per role and channel; minimum time between uses. |
| F-118 | "When X, do Y" automations | Staff create simple rules, such as "when someone joins with a given role, send a given message". |
| F-119 | Setup assistant and diagnostics | Guides the first setup and points out wrong permissions or settings. |
| F-120 | Configuration inside Discord | Button panels to configure modules without leaving Discord. |
| F-121 | Staff web panel | A site only for staff to configure and follow everything; panel managers are defined by role. |
| F-123 | My data | The member sees, exports and deletes their own data. |
| F-124 | Languages and gender in sentences | Brazilian Portuguese and English, per server and per member; the member chooses a gender so the bot can inflect sentences. |

## Out of scope

Not part of this project, with or without a toggle:

- Music, radio and soundboard (use a dedicated music bot).
- Table and card games (blackjack, roulette, card party games, RPG tables).
- Real money: donations, premium plans, paid tiers. The virtual coin can never be bought.
- NSFW content.
- Stealing coins from other members; Russian roulette.
- AI image generation; OCR of screenshots.
- Services only DISBOARD can provide (bump, public server listing); bot-list voting and global announcements across servers.
- Twitch follow, subscription and bits alerts.
- Bridges to Telegram, Slack or IRC; third-party plugins and an owner `eval` command.
- Server info and counter channels, utilities (calculator, weather, translation, search, AFK, emoji tools, parcel tracking), audio recording, simple chatbot and user-installed commands: not planned.

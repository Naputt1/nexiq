/**
 * Ambiguous-query corpus for `find_entity` benchmarking, with ground truth
 * derived from the `large` fixture (mattermost-webapp snapshot).
 *
 * Ground truth was derived by scanning the fixture source and its analysed
 * workspace export index (fixture/.nexiq/cache/*.sqlite, table
 * `package_export_index`) — see the `verification` note on each query.
 *
 * Categories:
 *  (a) type-only / descriptive  — no name given, only a description of the entity
 *  (b) partial / garbled        — mistyped name fragments; the query string is
 *                                 guaranteed NOT to appear verbatim as an
 *                                 identifier in the fixture
 *  (c) naming-variant           — same entity named in a different convention
 *                                 (kebab-case, snake_case, ALLCAPS, spaces)
 *  (d) collision                — queries expected to legitimately match
 *                                 multiple components; ground truth is a SET,
 *                                 any member counts as a hit
 */

export type GroundTruth = string[] | { set: string[] };

export type CorpusCategory = "type-only" | "garbled" | "naming-variant" | "collision";

export interface CorpusQuery {
	id: string;
	category: CorpusCategory;
	query: string;
	groundTruth: GroundTruth;
	/** how the referent(s) were verified against the fixture */
	verification: string;
}

export const CATEGORIES: CorpusCategory[] = [
	"type-only",
	"garbled",
	"naming-variant",
	"collision",
];

/** Fixture paths below are relative to the fixture root (mattermost-webapp). */
export const corpus: CorpusQuery[] = [
	// ── (a) type-only + descriptive ──────────────────────────────────────────
	{
		id: "a01",
		category: "type-only",
		query: "the sidebar component",
		groundTruth: ["Sidebar"],
		verification:
			"class `Sidebar` exported from /components/sidebar/sidebar.tsx (confirmed in source + package_export_index)",
	},
	{
		id: "a02",
		category: "type-only",
		query: "the tooltip component",
		groundTruth: ["Tooltip"],
		verification:
			"component exported from /components/tooltip.tsx (package_export_index, kind=component)",
	},
	{
		id: "a03",
		category: "type-only",
		query: "the generic modal component",
		groundTruth: ["GenericModal"],
		verification:
			"class `GenericModal` in packages/components/src/generic_modal/generic_modal.tsx (read source; re-exported from @mattermost/components index)",
	},
	{
		id: "a04",
		category: "type-only",
		query: "the component that shows a user avatar",
		groundTruth: ["Avatar"],
		verification:
			"export `Avatar` at /components/widgets/users/avatar/avatar.tsx (package_export_index)",
	},
	{
		id: "a05",
		category: "type-only",
		query: "the settings page component",
		groundTruth: ["UserSettings"],
		verification:
			"class `UserSettings` in /components/user_settings/user_settings.tsx; confirmed dir layout (user_settings/{advanced,display,general,notifications,security})",
	},
	{
		id: "a06",
		category: "type-only",
		query: "the sidebar for the settings pages",
		groundTruth: ["SettingsSidebar"],
		verification:
			"class `SettingsSidebar` in /components/settings_sidebar/settings_sidebar.tsx (package_export_index)",
	},
	{
		id: "a07",
		category: "type-only",
		query: "the modal that confirms destructive actions",
		groundTruth: ["ConfirmModal"],
		verification:
			"class `ConfirmModal` in /components/confirm_modal.tsx (package_export_index; the shared confirm dialog, not a domain-specific Confirm*Modal)",
	},
	{
		id: "a08",
		category: "type-only",
		query: "the button that shows a spinner while saving",
		groundTruth: ["SpinnerButton"],
		verification:
			"class `SpinnerButton` in /components/spinner_button.tsx (package_export_index)",
	},
	{
		id: "a09",
		category: "type-only",
		query: "the hook that reads user preferences",
		groundTruth: ["usePreference"],
		verification:
			"function `usePreference` in /components/common/hooks/usePreference.ts (file listed in fixture; export seen in package_export_index)",
	},
	{
		id: "a10",
		category: "type-only",
		query: "the hook that detects clicks outside an element",
		groundTruth: ["useClickOutsideRef"],
		verification:
			"read packages/components/src/common/hooks/useClickOutsideRef.ts; exported function of that name (also a same-named webapp hook in /components/global_header/hooks.tsx)",
	},
	{
		id: "a11",
		category: "type-only",
		query: "the hook that measures punchouts",
		groundTruth: ["useMeasurePunchouts"],
		verification:
			"export `useMeasurePunchouts` from packages/components/src/common/hooks/useMeasurePunchouts.ts (source read; package_export_index)",
	},
	{
		id: "a12",
		category: "type-only",
		query: "the hook that checks whether an element is available",
		groundTruth: ["useElementAvailable"],
		verification:
			"function `useElementAvailable` in packages/components/src/common/hooks/useElementAvailable.ts (source read; re-exported from @mattermost/components index.tsx)",
	},
	{
		id: "a13",
		category: "type-only",
		query: "the backdrop behind the tour tip",
		groundTruth: ["TourTipBackdrop"],
		verification:
			"component `TourTipBackdrop` in packages/components/src/tour_tip/tour_tip_backdrop.tsx (source read; package_export_index)",
	},
	{
		id: "a14",
		category: "type-only",
		query: "the function that joins a channel",
		groundTruth: ["joinChannel"],
		verification:
			"`export function joinChannel(...)` in packages/mattermost-redux/src/actions/channels.ts:644 (grep of source)",
	},
	{
		id: "a15",
		category: "type-only",
		query: "the action that marks a channel as viewed",
		groundTruth: ["markChannelAsViewed"],
		verification:
			"`export function markChannelAsViewed(...)` in packages/mattermost-redux/src/actions/channels.ts:800 (grep of source)",
	},
	{
		id: "a16",
		category: "type-only",
		query: "the tooltip widget for simple hover hints",
		groundTruth: ["SimpleTooltip"],
		verification:
			"export `SimpleTooltip` at /components/widgets/simple_tooltip/simple_tooltip.tsx (package_export_index)",
	},
	{
		id: "a17",
		category: "type-only",
		query: "the popover that shows a user's profile",
		groundTruth: ["ProfilePopover"],
		verification:
			"export `ProfilePopover` at /components/profile_popover/ (package_export_index: index.ts + component file)",
	},
	{
		id: "a18",
		category: "type-only",
		query: "the component that lists several avatars",
		groundTruth: ["Avatars"],
		verification:
			"export `Avatars` at /components/widgets/users/avatars/avatars.tsx (package_export_index)",
	},

	// ── (b) partial / garbled names (never appear verbatim in the fixture) ───
	{
		id: "b01",
		category: "garbled",
		query: "sidebr",
		groundTruth: ["Sidebar"],
		verification:
			"grep of fixture for 'sidebr' returns no identifier; target class `Sidebar` verified at /components/sidebar/sidebar.tsx",
	},
	{
		id: "b02",
		category: "garbled",
		query: "PostListRw",
		groundTruth: ["PostListRow"],
		verification:
			"'PostListRw' appears nowhere in the fixture; `PostListRow` class at /components/post_view/post_list_row/post_list_row.tsx (package_export_index)",
	},
	{
		id: "b03",
		category: "garbled",
		query: "chanl list",
		groundTruth: ["ChannelList"],
		verification:
			"'chanl' appears nowhere in the fixture; two distinct `ChannelList` components exist (admin_console/team_channel_settings and data_retention, both channel_list.tsx) — single name ground truth",
	},
	{
		id: "b04",
		category: "garbled",
		query: "confrm modal",
		groundTruth: ["ConfirmModal"],
		verification:
			"'confrm' appears nowhere in the fixture; `ConfirmModal` at /components/confirm_modal.tsx",
	},
	{
		id: "b05",
		category: "garbled",
		query: "userstngs",
		groundTruth: ["UserSettings"],
		verification:
			"'userstngs' appears nowhere in the fixture; `UserSettings` at /components/user_settings/user_settings.tsx",
	},
	{
		id: "b06",
		category: "garbled",
		query: "skelton loader",
		groundTruth: { set: ["CircleSkeletonLoader", "RectangleSkeletonLoader"] },
		verification:
			"'skelton' appears nowhere; both loaders exported from packages/components/src/skeleton_loader/index.tsx (source read; package_export_index)",
	},
	{
		id: "b07",
		category: "garbled",
		query: "genral modal",
		groundTruth: ["GenericModal"],
		verification:
			"'genral' appears nowhere; `GenericModal` class verified in packages/components/src/generic_modal/generic_modal.tsx",
	},
	{
		id: "b08",
		category: "garbled",
		query: "profle popovr",
		groundTruth: ["ProfilePopover"],
		verification:
			"'profle'/'popovr' appear nowhere; `ProfilePopover` at /components/profile_popover/",
	},
	{
		id: "b09",
		category: "garbled",
		query: "textbx",
		groundTruth: ["Textbox"],
		verification:
			"'textbx' appears nowhere; class `Textbox` at /components/textbox/textbox.tsx (package_export_index)",
	},

	// ── (c) naming-variant ───────────────────────────────────────────────────
	{
		id: "c01",
		category: "naming-variant",
		query: "side-bar",
		groundTruth: ["Sidebar"],
		verification:
			"kebab-case spelling of camelCase `Sidebar` at /components/sidebar/sidebar.tsx; the literal identifier `SideBar` does not exist in the fixture",
	},
	{
		id: "c02",
		category: "naming-variant",
		query: "USERAVATAR",
		groundTruth: ["Avatar"],
		verification:
			"ALLCAPS compound of a camelCase name; fixture has `Avatar` at /components/widgets/users/avatar/avatar.tsx (no identifier contains the literal 'USERAVATAR')",
	},
	{
		id: "c03",
		category: "naming-variant",
		query: "generic-modal",
		groundTruth: ["GenericModal"],
		verification:
			"kebab-case of `GenericModal` (packages/components/src/generic_modal/generic_modal.tsx, dir name is already kebab)",
	},
	{
		id: "c04",
		category: "naming-variant",
		query: "confirm_modal",
		groundTruth: ["ConfirmModal"],
		verification:
			"snake_case of `ConfirmModal` (/components/confirm_modal.tsx); dir-less file is confirm_modal.tsx so this matches the file naming, not the identifier",
	},
	{
		id: "c05",
		category: "naming-variant",
		query: "simple tooltip",
		groundTruth: ["SimpleTooltip"],
		verification:
			"space-separated camelCase; `SimpleTooltip` at /components/widgets/simple_tooltip/simple_tooltip.tsx",
	},
	{
		id: "c06",
		category: "naming-variant",
		query: "use preference",
		groundTruth: ["usePreference"],
		verification:
			"space-separated hook name; `usePreference` at /components/common/hooks/usePreference.ts",
	},
	{
		id: "c07",
		category: "naming-variant",
		query: "sidebar-channel-link",
		groundTruth: ["SidebarChannelLink"],
		verification:
			"kebab-case of `SidebarChannelLink` (class at /components/sidebar/sidebar_channel/sidebar_channel_link/sidebar_channel_link.tsx; dir name kebab)",
	},

	// ── (d) collisions by design — ground truth is a SET ────────────────────
	{
		id: "d01",
		category: "collision",
		query: "header",
		groundTruth: {
			set: [
				"Header",
				"ChannelHeaderDropdown",
				"EditChannelHeaderModal",
				"MobileSidebarHeader",
				"AdminSidebarHeader",
			],
		},
		verification:
			"package_export_index: `Header` resolves to 5 distinct files (widgets/header, header_footer_route, gif_picker, channel_members_rhs, channel_info_rhs); the other four are verified header components in /components/",
	},
	{
		id: "d02",
		category: "collision",
		query: "tooltip",
		groundTruth: {
			set: [
				"Tooltip",
				"SimpleTooltip",
				"LinkTooltip",
				"ReactionTooltip",
				"ArchivedTooltip",
				"useTooltip",
			],
		},
		verification:
			"all six verified in package_export_index: /components/tooltip.tsx, /components/widgets/simple_tooltip/simple_tooltip.tsx, /components/link_tooltip/link_tooltip.tsx, /components/post_view/reaction/reaction_tooltip/reaction_tooltip.tsx, /components/file_attachment/archived_tooltip.tsx, /components/common/hooks/useTooltip.tsx",
	},
	{
		id: "d03",
		category: "collision",
		query: "avatar",
		groundTruth: { set: ["Avatar", "Avatars"] },
		verification:
			"`Avatar` (/components/widgets/users/avatar/avatar.tsx) and `Avatars` (/components/widgets/users/avatars/avatars.tsx), both verified in package_export_index",
	},
	{
		id: "d04",
		category: "collision",
		query: "popover",
		groundTruth: {
			set: ["Popover", "ProfilePopover", "UserGroupPopover", "TaskListPopover"],
		},
		verification:
			"`Popover` at /components/widgets/popover/index.tsx, `ProfilePopover` at /components/profile_popover/, `UserGroupPopover` at /components/user_group_popover/, `TaskListPopover` at /components/onboarding_tasklist/ — all in package_export_index",
	},
	{
		id: "d05",
		category: "collision",
		query: "post list",
		groundTruth: { set: ["PostList", "PostListRow"] },
		verification:
			"`PostList` class in /components/post_view/post_list/post_list.tsx (and post_list_virtualized); `PostListRow` in /components/post_view/post_list_row/ — verified in package_export_index",
	},
	{
		id: "d06",
		category: "collision",
		query: "modal",
		groundTruth: {
			set: [
				"GenericModal",
				"ConfirmModal",
				"AboutBuildModal",
				"AccessHistoryModal",
				"ActivityLogModal",
			],
		},
		verification:
			"the fixture exports 50+ *Modal components; this set samples verified ones (GenericModal, ConfirmModal in package root packages/, AboutBuildModal /components/about_build_modal/, AccessHistoryModal, ActivityLogModal)",
	},
];

export function isSetGroundTruth(gt: GroundTruth): gt is { set: string[] } {
	return !Array.isArray(gt);
}

export function groundTruthNames(gt: GroundTruth): string[] {
	return Array.isArray(gt) ? gt : gt.set;
}

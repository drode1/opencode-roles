#![forbid(unsafe_code)]

use rune::{col, row, text, AppSpec, Cursor, Cx, El, TextEdit};
use rune_kit::shell::{Sidebar, SidebarRow};
use rune_kit::{
    glyphs, Button, ButtonVariant, Card, ControlSize, IconButton, IconButtonVariant, Select,
    TextInput,
};

const MODELS: [&str; 7] = [
    "anthropic/claude-opus-5-6",
    "anthropic/claude-sonnet-5-6",
    "cursor/grok-4.7",
    "opencode/deepseek-v4.1-flash-free",
    "opencode-go/deepseek-v4.1-flash",
    "openai/gpt-6.3-astra",
    "opencode/flat-v1.1-free",
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Effort {
    Low,
    Medium,
    High,
    Max,
}

impl Effort {
    const ALL: [&'static str; 4] = ["low", "medium", "high", "max"];

    fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Max => "max",
        }
    }

    fn next(self) -> Self {
        match self {
            Self::Low => Self::Medium,
            Self::Medium => Self::High,
            Self::High => Self::Max,
            Self::Max => Self::Low,
        }
    }
}

struct Role {
    name: &'static str,
    models: &'static [&'static str],
    effort: Effort,
    agents: &'static [&'static str],
}

struct State {
    roles: Vec<Role>,
    search: TextEdit,
    role_name: TextEdit,
}

impl Default for State {
    fn default() -> Self {
        Self {
            roles: vec![
                Role {
                    name: "developer",
                    models: &MODELS[5..7],
                    effort: Effort::Medium,
                    agents: &["build", "plan"],
                },
                Role {
                    name: "reviewer",
                    models: &MODELS[0..2],
                    effort: Effort::Medium,
                    agents: &["review"],
                },
                Role {
                    name: "fixer",
                    models: &MODELS[2..3],
                    effort: Effort::High,
                    agents: &[],
                },
            ],
            search: TextEdit::new(""),
            role_name: TextEdit::new(""),
        }
    }
}

fn body_text(value: &str, kit: &rune_kit::Kit) -> El {
    text(value).font(kit.ty.body).color(kit.c.text_base)
}

fn muted(value: &str, kit: &rune_kit::Kit) -> El {
    text(value).font(kit.ty.small).color(kit.c.text_muted)
}

fn remove_button(label: &str, kit: &rune_kit::Kit) -> El {
    IconButton::new(kit.glyph.close)
        .label(label)
        .variant(IconButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .build(kit)
}

fn effort_control(
    role_index: usize,
    effort: Effort,
    kit: &rune_kit::Kit,
    overlays: &mut Vec<El>,
) -> El {
    Select::new(format!("effort-{role_index}"), &Effort::ALL)
        .current(Some(effort.as_str()))
        .label(format!("Effort for role {role_index}"))
        .on_choose(move |state: &mut State, value: &str, _: &mut rune::Tx| {
            if let Some(role) = state.roles.get_mut(role_index) {
                role.effort = match value {
                    "medium" => Effort::Medium,
                    "high" => Effort::High,
                    "max" => Effort::Max,
                    _ => Effort::Low,
                };
            }
        })
        .build(kit, overlays)
}

fn model_row(
    role_index: usize,
    model_index: usize,
    model: &'static str,
    effort: Effort,
    kit: &rune_kit::Kit,
    overlays: &mut Vec<El>,
) -> El {
    row()
        .key(format!("model-{role_index}-{model_index}"))
        .w_full()
        .gap(8.0)
        .items_center()
        .child(body_text("=", kit).w(22.0).cursor(Cursor::Grab))
        .child(body_text(model, kit).grow(1.0))
        .child(effort_control(role_index, effort, kit, overlays))
        .child(remove_button("Remove model", kit))
}

fn role_card(
    index: usize,
    role: &Role,
    state: &State,
    kit: &rune_kit::Kit,
    overlays: &mut Vec<El>,
) -> El {
    let models = role.models.iter().enumerate().map(|(model_index, model)| {
        model_row(index, model_index, model, role.effort, kit, overlays)
    });

    let search = TextInput::new(&state.search)
        .placeholder("Search models or provider/model-id")
        .large()
        .on_edit(|state: &mut State| &mut state.search)
        .build(kit)
        .key(format!("search-input-{}", role.name));

    let card = Card::new()
        .child(
            row()
                .w_full()
                .items_center()
                .child(body_text(role.name, kit).font(kit.ty.ui_medium).grow(1.0))
                .child(remove_button("Remove role", kit)),
        )
        .child(
            col()
                .w_full()
                .gap(8.0)
                .children(models)
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .items_center()
                        .child(search.grow(1.0))
                        .child(
                            Button::new("Add")
                                .variant(ButtonVariant::Neutral)
                                .control_size(ControlSize::Small)
                                .build(kit),
                        ),
                )
                .child(
                    row()
                        .w_full()
                        .items_center()
                        .child(muted("Role agents", kit).grow(1.0)),
                )
                .children(role.agents.iter().map(|agent| {
                    row()
                        .w_full()
                        .items_center()
                        .gap(8.0)
                        .child(body_text("=", kit).w(22.0).cursor(Cursor::Grab))
                        .child(body_text(agent, kit).grow(1.0))
                        .child(remove_button("Unlink agent", kit))
                }))
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .items_center()
                        .child(muted("Agent name", kit).grow(1.0))
                        .child(
                            Button::new("Link agent")
                                .variant(ButtonVariant::Neutral)
                                .control_size(ControlSize::Small)
                                .build(kit),
                        ),
                ),
        )
        .build(kit)
        .fill(kit.c.layer_01)
        .radius(13.0)
        .border(1.0, kit.c.border_muted);

    card.key(format!("role-{}", role.name))
}

fn sidebar_item(
    name: &'static str,
    icon: &'static rune::Icon,
    selected: bool,
    kit: &rune_kit::Kit,
) -> El {
    SidebarRow::new(name)
        .icon(icon)
        .selected(selected)
        .height(32.0)
        .build(kit)
}

fn sidebar(kit: &rune_kit::Kit) -> El {
    let source = Sidebar::new()
        .label("Settings")
        .inset(8.0)
        .row_gap(2.0)
        .child(sidebar_item("Preferences", &glyphs::DASH, false, kit))
        .child(sidebar_item("Appearance", &glyphs::SPARKLE, false, kit))
        .child(sidebar_item(
            "Notifications",
            &glyphs::CIRCLE_CHECK,
            false,
            kit,
        ))
        .child(sidebar_item("Shortcuts", &glyphs::KEYBOARD, false, kit))
        .child(sidebar_item("Providers", &glyphs::FOLDER, false, kit))
        .child(sidebar_item("Models", &glyphs::FILE_CODE, false, kit))
        .child(sidebar_item("Extensions", &glyphs::PLUS, false, kit))
        .child(sidebar_item("Projects", &glyphs::FOLDER, false, kit))
        .child(sidebar_item("Worktrees", &glyphs::ARROW_RIGHT, false, kit))
        .child(sidebar_item("Server", &glyphs::INFO, false, kit))
        .child(sidebar_item("Pairing", &glyphs::COPY, false, kit))
        .child(sidebar_item("Browser", &glyphs::SEARCH, false, kit))
        .child(sidebar_item("Roles", &glyphs::STAR, true, kit))
        .child(sidebar_item("Experimental", &glyphs::WARNING, false, kit))
        .child(sidebar_item("About", &glyphs::INFO, false, kit))
        .build(kit);

    col()
        .w(250.0)
        .h_full()
        .pt(20.0)
        .pb(20.0)
        .fill(kit.c.layer_01)
        .child(
            row()
                .w_full()
                .h(44.0)
                .px(20.0)
                .items_center()
                .child(body_text("←  Back to app", kit)),
        )
        .child(
            row()
                .w_full()
                .px(20.0)
                .py(10.0)
                .child(muted("⌕  Search", kit)),
        )
        .child(source)
}

fn view(state: &State, cx: &mut Cx<State>) -> El {
    let kit = rune_theme_opencode::kit(cx.system_dark());
    let mut overlays = Vec::new();
    cx.foreground(kit.c.text_base);
    cx.press_cursor(Cursor::Pointer);

    let roles = state
        .roles
        .iter()
        .enumerate()
        .map(|(index, role)| role_card(index, role, state, &kit, &mut overlays));

    let role_input = TextInput::new(&state.role_name)
        .placeholder("Role name")
        .large()
        .on_edit(|state: &mut State| &mut state.role_name)
        .build(&kit)
        .key("role-name")
        .grow(1.0);

    let content = col()
        .w(900.0)
        .h_full()
        .pt(26.0)
        .pb(42.0)
        .pl(16.0)
        .pr(42.0)
        .gap(12.0)
        .fill(kit.c.bg_base)
        .child(body_text("Roles", &kit).font(kit.ty.ui_medium))
        .child(muted("Roles, model chains and agent bindings", &kit))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .items_center()
                .child(role_input)
                .child(
                    Button::new("+  Add role")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .build(&kit),
                ),
        )
        .child(
            row()
                .gap(8.0)
                .child(
                    Button::new("Save roles")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .build(&kit),
                )
                .child(
                    Button::new("Discard changes")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .build(&kit),
                ),
        )
        .children(roles);

    let root = row()
        .w_full()
        .h_full()
        .fill(kit.c.page)
        .child(sidebar(&kit))
        .child(content);

    rune_kit::root(root, overlays)
}

fn main() {
    rune::run(AppSpec::new("Roles", (1200.0, 900.0), State::default, view));
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Env, Runtime};

    #[test]
    fn native_roles_view_contains_ready_made_rune_components() {
        let mut runtime =
            Runtime::new(State::default(), view, (1200.0, 900.0), Env::new(true, 1.0));
        runtime.frame(0.0);
        assert!(runtime.find("model-0-0").is_some());
        assert!(runtime.find("effort-0-trigger").is_some());
        assert!(runtime.find("role-developer").is_some());
        assert!(runtime.find("sidebar").is_some());
        assert!(runtime.find("search-input-developer").is_some());
    }

    #[test]
    fn effort_cycles_without_javascript_or_css() {
        assert_eq!(Effort::Low.next(), Effort::Medium);
        assert_eq!(Effort::Medium.next(), Effort::High);
        assert_eq!(Effort::High.next(), Effort::Max);
        assert_eq!(Effort::Max.next(), Effort::Low);
    }

    #[test]
    fn empty_roles_view_keeps_role_creation_controls() {
        let state = State {
            roles: Vec::new(),
            ..State::default()
        };
        let mut runtime = Runtime::new(state, view, (1200.0, 900.0), Env::new(true, 1.0));
        runtime.frame(0.0);
        assert!(runtime.find("role-name").is_some());
    }
}

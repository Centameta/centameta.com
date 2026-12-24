#![cfg(any(test, target_arch = "wasm32"))]
#![cfg_attr(all(test, not(target_arch = "wasm32")), allow(dead_code))]

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Pane {
    #[serde(rename = "terminal-1")]
    Terminal1,
    Circuit,
    Simulation,
    #[serde(rename = "terminal-2")]
    Terminal2,
    EdgeDevice,
    Dashboard,
    CodeEditor,
    Server,
}

impl Pane {
    const DEFAULT: [Self; 6] = [
        Self::Terminal1,
        Self::Circuit,
        Self::Simulation,
        Self::Terminal2,
        Self::EdgeDevice,
        Self::Dashboard,
    ];
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Plane {
    Node,
    Edge,
    Cloud,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
enum Command {
    #[serde(rename = "play")]
    Play,
    #[serde(rename = "pause")]
    Pause,
    #[serde(rename = "step")]
    Step,
    #[serde(rename = "reset")]
    Reset,
}

impl Command {
    fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "play" => Some(Self::Play),
            "pause" => Some(Self::Pause),
            "step" => Some(Self::Step),
            "reset" => Some(Self::Reset),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
struct Demo {
    engine: String,
    fixture: String,
    manifest: String,
    node_log: Vec<NodeFrame>,
    edge_log: Vec<EdgeFrame>,
    fidelity: String,
    gaps: Vec<Gap>,
    uart: Vec<Uart>,
    analog: Analog,
    edge_config: EdgeConfig,
    telemetry: Vec<Reading>,
}

#[derive(Clone, Debug, Deserialize)]
struct EdgeConfig {
    serial_source: String,
    broker: String,
    topic: String,
}

#[derive(Clone, Debug, Deserialize)]
struct Gap {
    detail: String,
}

#[derive(Clone, Debug, Deserialize)]
struct Uart {
    cycles: u64,
    text: String,
}

#[derive(Clone, Debug, Deserialize)]
struct Analog {
    fixture: String,
    channel: String,
    samples: Vec<[f64; 2]>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct NodeFrame {
    components: Option<Vec<String>>,
    connections: Option<Vec<Connection>>,
    uart_chunks: usize,
    passed: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Connection {
    from: String,
    to: String,
    signal: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
struct EdgeFrame {
    stage: usize,
    telemetry_count: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Reading {
    node: [u8; 16],
    record: [u8; 16],
    temperature_centi_c: i16,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Patch {
    Clock { cursor: usize, playing: bool },
    Node(NodeFrame),
    Edge { stage: usize },
    Cloud { telemetry: Vec<Reading> },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Event {
    ts_ms: u64,
    plane: Plane,
    pane_id: Pane,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<Command>,
    state_patch: Patch,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Clock {
    cursor: usize,
    playing: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
struct State {
    node_clock: Clock,
    edge_clock: Clock,
    components: Vec<String>,
    connections: Vec<Connection>,
    uart_chunks: usize,
    passed: bool,
    edge: usize,
    telemetry: Vec<Reading>,
}

impl State {
    fn clock(&self, source: Pane) -> Clock {
        if source == Pane::Terminal2 {
            self.edge_clock
        } else {
            self.node_clock
        }
    }

    fn apply(&mut self, event: &Event) {
        match &event.state_patch {
            Patch::Clock { cursor, playing } => {
                let clock = Clock {
                    cursor: *cursor,
                    playing: *playing,
                };
                if event.plane == Plane::Node {
                    self.node_clock = clock;
                } else {
                    self.edge_clock = clock;
                }
            }
            Patch::Node(frame) => {
                if let Some(components) = &frame.components {
                    self.components.clone_from(components);
                }
                if let Some(connections) = &frame.connections {
                    self.connections.clone_from(connections);
                }
                self.uart_chunks = frame.uart_chunks;
                self.passed = frame.passed;
            }
            Patch::Edge { stage } => self.edge = *stage,
            Patch::Cloud { telemetry } => self.telemetry.clone_from(telemetry),
        }
    }
}

const TICK_MS: u32 = 420;

impl Demo {
    fn parse(json: &str) -> Result<Self, String> {
        let demo: Self = serde_json::from_str(json).map_err(|error| error.to_string())?;
        if demo.node_log.is_empty()
            || demo.edge_log.is_empty()
            || demo
                .node_log
                .iter()
                .any(|frame| frame.uart_chunks > demo.uart.len())
            || demo
                .edge_log
                .iter()
                .any(|frame| frame.telemetry_count > demo.telemetry.len() || frame.stage > 2)
        {
            return Err("Invalid replay frame or empty command log".into());
        }
        Ok(demo)
    }

    fn end(&self, source: Pane) -> usize {
        if source == Pane::Terminal2 {
            self.edge_log.len()
        } else {
            self.node_log.len()
        }
    }

    fn events(&self, state: &State, source: Pane, command: Command) -> Vec<Event> {
        let clock = state.clock(source);
        let end = self.end(source);
        let cursor = match command {
            Command::Reset => 0,
            Command::Step => (clock.cursor + 1).min(end),
            _ => clock.cursor,
        };
        let playing = cursor < end
            && match command {
                Command::Play => true,
                Command::Step => clock.playing,
                Command::Pause | Command::Reset => false,
            };
        let ts_ms = cursor as u64 * u64::from(TICK_MS);
        let event = |plane, pane_id, command, state_patch| Event {
            ts_ms,
            plane,
            pane_id,
            command,
            state_patch,
        };
        let mut events = vec![event(
            if source == Pane::Terminal2 {
                Plane::Edge
            } else {
                Plane::Node
            },
            source,
            Some(command),
            Patch::Clock { cursor, playing },
        )];
        if cursor == clock.cursor && command != Command::Reset {
            return events;
        }
        if source == Pane::Terminal2 {
            let frame = cursor
                .checked_sub(1)
                .map(|i| self.edge_log[i].clone())
                .unwrap_or_default();
            events.push(event(
                Plane::Edge,
                Pane::EdgeDevice,
                None,
                Patch::Edge { stage: frame.stage },
            ));
            events.push(event(
                Plane::Cloud,
                Pane::Dashboard,
                None,
                Patch::Cloud {
                    telemetry: self.telemetry[..frame.telemetry_count].to_vec(),
                },
            ));
        } else {
            let frame = cursor
                .checked_sub(1)
                .map(|i| self.node_log[i].clone())
                .unwrap_or_else(|| NodeFrame {
                    components: Some(Vec::new()),
                    connections: Some(Vec::new()),
                    ..NodeFrame::default()
                });
            events.push(event(Plane::Node, Pane::Circuit, None, Patch::Node(frame)));
        }
        events
    }
}

const TERMINALS: [Pane; 2] = [Pane::Terminal1, Pane::Terminal2];

#[cfg(target_arch = "wasm32")]
mod ui;

#[cfg(test)]
mod tests {
    use super::*;

    fn run(demo: &Demo, state: &mut State, source: Pane, command: &str) -> Vec<Event> {
        let events = demo.events(state, source, Command::parse(command).unwrap());
        for event in &events {
            state.apply(event);
        }
        events
    }

    #[test]
    fn replay_reproduces_events_and_state_after_reset() {
        let demo = Demo::parse(include_str!("../../../preview/demo.json")).unwrap();
        let mut state = State::default();
        let replay = |state: &mut State| {
            TERMINALS
                .into_iter()
                .flat_map(|pane| (0..demo.end(pane)).map(move |_| pane))
                .flat_map(|pane| run(&demo, state, pane, "step"))
                .collect::<Vec<_>>()
        };
        let first = replay(&mut state);
        let expected = state.clone();
        assert!(expected.passed);
        assert_eq!(expected.telemetry, demo.telemetry);
        for pane in TERMINALS {
            run(&demo, &mut state, pane, "reset");
        }
        assert_eq!(state, State::default());
        assert_eq!(first, replay(&mut state));
        assert_eq!(state, expected);
    }

    #[test]
    fn terminals_share_commands_and_emit_typed_plane_events() {
        let demo = Demo::parse(include_str!("../../../preview/demo.json")).unwrap();
        let mut state = State::default();
        let first = run(&demo, &mut state, Pane::Terminal1, "step");
        assert!(first.iter().all(|event| event.plane == Plane::Node));
        assert_eq!(state.edge_clock, Clock::default());
        let second = run(&demo, &mut state, Pane::Terminal2, "step");
        assert!(second.iter().all(|event| event.plane != Plane::Node));
        let wire = serde_json::to_value(&second[0]).unwrap();
        assert_eq!(wire["pane_id"], "terminal-2");
        assert_eq!(wire["plane"], "edge");
        assert_eq!(wire["command"], "step");
        assert_eq!(state.node_clock.cursor, 1);
        assert_eq!(state.edge, 1);
        assert!(Command::parse("run arbitrary").is_none());
    }

    #[test]
    fn replacement_scenario_updates_later_circuit_and_output_patches() {
        let mut fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../preview/demo.json")).unwrap();
        fixture["node_log"][1]["components"] = serde_json::json!(["Controller", "Relay"]);
        fixture["node_log"][1]["connections"] =
            serde_json::json!([{"from":"Controller","to":"Relay","signal":"PA3"}]);
        fixture["telemetry"][0]["temperature_centi_c"] = serde_json::json!(-510);
        let demo = Demo::parse(&fixture.to_string()).unwrap();
        let mut state = State::default();
        run(&demo, &mut state, Pane::Terminal1, "step");
        assert_eq!(state.components, ["ESP32-C3 DevKit"]);
        assert!(state.connections.is_empty());
        run(&demo, &mut state, Pane::Terminal1, "step");
        assert_eq!(state.components, ["Controller", "Relay"]);
        assert_eq!(state.connections[0].signal, "PA3");
        assert_eq!(state.uart_chunks, 1);
        for _ in 0..3 {
            run(&demo, &mut state, Pane::Terminal2, "step");
        }
        assert_eq!(state.telemetry[0].temperature_centi_c, -510);
    }
}

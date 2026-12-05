use std::mem::ManuallyDrop;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};
use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use windows::Win32::System::Variant::{VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_I4};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::WindowsAndMessaging::{GWL_STYLE, GetClassNameW, GetWindowLongPtrW};

use crate::desktop::{EditAction, Newline, Target, inline_edit};
use crate::{Apartment, Wire};

const FOCUS_WAIT: Duration = Duration::from_millis(320);
const INPUT_DEADLINE: Duration = Duration::from_millis(950);
const REGION_INTERVAL: Duration = Duration::from_millis(850);
const NO_EDIT: &str = "Windows 输入焦点已变化，请重新点选输入框。";

#[derive(Clone, Copy, Serialize)]
pub struct Region {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    multiline: bool,
    can_submit: bool,
    password: bool,
}

#[derive(Clone, Copy)]
struct Field {
    rect: RECT,
    newline: Newline,
    can_submit: bool,
    password: bool,
}

struct Shared {
    target: Mutex<Option<Target>>,
    epoch: AtomicU64,
}

impl Shared {
    fn allows(&self, epoch: u64) -> bool {
        self.epoch.load(Ordering::Acquire) == epoch
    }
}

enum Job {
    Tap {
        id: Value,
        token: String,
        epoch: u64,
        target: Target,
        point: POINT,
        until: Instant,
    },
    Input {
        id: Value,
        token: String,
        epoch: u64,
        action: EditAction,
        text: Option<String>,
        until: Instant,
    },
}

enum Reply {
    Regions(Target, Vec<Region>),
    Tap {
        id: Value,
        epoch: u64,
        result: Result<Option<(String, Field)>, &'static str>,
    },
    Input(Value, Result<(), &'static str>),
    Cleared(u64),
}

pub struct Editor {
    shared: Arc<Shared>,
    jobs: SyncSender<Job>,
    replies: Receiver<Reply>,
    pub regions: Vec<Region>,
    pub token: Option<String>,
}

impl Editor {
    pub fn open() -> Self {
        let shared = Arc::new(Shared {
            target: Mutex::new(None),
            epoch: AtomicU64::new(1),
        });
        let (jobs, requests) = mpsc::sync_channel(12);
        let (output, replies) = mpsc::channel();
        let worker = shared.clone();
        std::thread::spawn(move || run(&worker, requests, output));
        Self {
            shared,
            jobs,
            replies,
            regions: Vec::new(),
            token: None,
        }
    }

    pub fn set_target(&mut self, target: Option<Target>) {
        self.invalidate();
        self.regions.clear();
        *self.shared.target.lock().unwrap() = target;
    }

    pub fn invalidate(&mut self) {
        self.token = None;
        self.shared.epoch.fetch_add(1, Ordering::AcqRel);
    }

    pub fn tap(&self, wire: &Wire, id: Value, target: Target, point: POINT) {
        let Some(token) = id.as_str().map(str::to_owned) else {
            tap_ack(wire, id, Ok(None));
            return;
        };
        let job = Job::Tap {
            id: id.clone(),
            token,
            target,
            point,
            epoch: self.shared.epoch.load(Ordering::Acquire),
            until: Instant::now() + INPUT_DEADLINE,
        };
        if self.jobs.try_send(job).is_err() {
            tap_ack(wire, id, Ok(None));
        }
    }

    pub fn edit(
        &self,
        wire: &Wire,
        id: Value,
        token: String,
        action: EditAction,
        text: Option<String>,
    ) {
        if self.token.as_deref() != Some(token.as_str()) {
            input_ack(wire, id, Err(NO_EDIT));
            return;
        }
        let job = Job::Input {
            id: id.clone(),
            token,
            action,
            text,
            epoch: self.shared.epoch.load(Ordering::Acquire),
            until: Instant::now() + INPUT_DEADLINE,
        };
        if self.jobs.try_send(job).is_err() {
            input_ack(wire, id, Err("Windows 正忙，请确认焦点后再试。"));
        }
    }

    pub fn poll(&mut self, wire: &Wire) {
        while let Ok(reply) = self.replies.try_recv() {
            match reply {
                Reply::Regions(target, regions) => {
                    if *self.shared.target.lock().unwrap() == Some(target) {
                        self.regions = regions;
                    }
                }
                Reply::Tap { id, epoch, result } => {
                    if !self.shared.allows(epoch) {
                        tap_ack(wire, id, Err(NO_EDIT));
                    } else {
                        self.token = result
                            .as_ref()
                            .ok()
                            .and_then(|value| value.as_ref().map(|(token, _)| token.clone()));
                        tap_ack(wire, id, result);
                    }
                }
                Reply::Input(id, result) => input_ack(wire, id, result),
                Reply::Cleared(epoch) if self.shared.allows(epoch) => self.token = None,
                Reply::Cleared(_) => {}
            }
        }
    }
}

pub fn no_text_tap(wire: &Wire, id: Value, result: Result<(), &'static str>) {
    tap_ack(wire, id, result.map(|()| None));
}

fn tap_ack(wire: &Wire, id: Value, result: Result<Option<(String, Field)>, &'static str>) {
    let (token, multiline, can_submit, password) = result
        .as_ref()
        .ok()
        .and_then(|value| value.as_ref())
        .map_or((None, false, false, false), |(token, field)| {
            (
                Some(token.as_str()),
                field.newline.available(),
                field.can_submit,
                field.password,
            )
        });
    wire.event(json!({
        "type": "input-result", "id": id, "ok": result.is_ok(), "reason": result.as_ref().err(),
        "editToken": token, "multiline": multiline, "canSubmit": can_submit, "password": password,
    }));
}

fn input_ack(wire: &Wire, id: Value, result: Result<(), &'static str>) {
    wire.event(
        json!({"type": "input-result", "id": id, "ok": result.is_ok(), "reason": result.err()}),
    );
}

struct Lease {
    target: Target,
    focus: HWND,
    token: String,
    epoch: u64,
    element: IUIAutomationElement,
}

struct Uia {
    client: IUIAutomation2,
    edits: IUIAutomationCondition,
}

impl Uia {
    fn open() -> windows::core::Result<Self> {
        unsafe {
            let client: IUIAutomation2 =
                CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
            client.SetConnectionTimeout(145)?;
            client.SetTransactionTimeout(145)?;
            client.SetAutoSetFocus(false)?;
            let edit = client.CreatePropertyCondition(
                UIA_ControlTypePropertyId,
                &integer(UIA_EditControlTypeId.0),
            )?;
            let document = client.CreatePropertyCondition(
                UIA_ControlTypePropertyId,
                &integer(UIA_DocumentControlTypeId.0),
            )?;
            let edits = client.CreateOrCondition(&edit, &document)?;
            Ok(Self { client, edits })
        }
    }

    fn field(&self, target: Target, element: &IUIAutomationElement) -> Option<Field> {
        unsafe {
            let role = element.CurrentControlType().ok()?;
            if element.CurrentProcessId().ok()? != target.pid as i32
                || ![UIA_EditControlTypeId, UIA_DocumentControlTypeId].contains(&role)
                || !element.CurrentIsEnabled().ok()?.as_bool()
                || element.CurrentIsOffscreen().ok()?.as_bool()
            {
                return None;
            }
            let native = element.CurrentNativeWindowHandle().unwrap_or_default();
            if !native.0.is_null() && !target.contains_window(native) {
                return None;
            }
            let password = element.CurrentIsPassword().ok()?.as_bool();
            let edit_style = hwnd_edit_style(native);
            let aria = (edit_style.is_none() && !password)
                .then(|| {
                    element
                        .CurrentAriaProperties()
                        .ok()
                        .map(|value| value.to_string())
                })
                .flatten();
            let value =
                element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId);
            let writable = if let Ok(value) = value {
                !value.CurrentIsReadOnly().ok()?.as_bool()
            } else {
                (aria
                    .as_deref()
                    .and_then(|value| aria_bool(value, "readonly"))
                    == Some(false)
                    || role == UIA_EditControlTypeId && password)
                    && element
                        .GetCurrentPatternAs::<IUIAutomationTextEditPattern>(UIA_TextEditPatternId)
                        .is_ok()
                    || password && edit_style.is_some_and(|style| style & 0x0800 == 0)
            };
            if !writable {
                return None;
            }
            let rect = element.CurrentBoundingRectangle().ok()?;
            let newline = if password {
                Newline::None
            } else if let Some(style) = edit_style {
                if style & 0x0004 != 0 {
                    Newline::WindowsEdit
                } else {
                    Newline::None
                }
            } else if aria
                .as_deref()
                .and_then(|value| aria_bool(value, "multiline"))
                == Some(false)
            {
                Newline::None
            } else {
                Newline::Clipboard
            };
            Some(Field {
                rect,
                newline,
                can_submit: matches!(newline, Newline::Clipboard),
                password,
            })
        }
    }

    fn scan(&self, target: Target) -> Vec<Region> {
        if !target.allows_input() || !matches!(target.state(), "ready" | "background") {
            return Vec::new();
        }
        let Some(frame) = target.bounds() else {
            return Vec::new();
        };
        let Ok(root) = (unsafe { self.client.ElementFromHandle(target.hwnd()) }) else {
            return Vec::new();
        };
        let start = Instant::now();
        let Ok(candidates) = (unsafe { root.FindAll(TreeScope_Descendants, &self.edits) }) else {
            return Vec::new();
        };
        let mut regions = Vec::new();
        for index in 0..unsafe { candidates.Length() }.unwrap_or(0).min(32) {
            if start.elapsed() > Duration::from_millis(190) {
                break;
            }
            let Ok(element) = (unsafe { candidates.GetElement(index) }) else {
                continue;
            };
            if let Some(field) = self.field(target, &element) {
                if let Some(region) = normalize(frame, field) {
                    regions.push(region);
                }
            }
        }
        regions
    }

    fn focused(&self, target: Target) -> Option<(HWND, IUIAutomationElement)> {
        if target.state() != "ready" {
            return None;
        }
        let focus = target.input_focus()?;
        let element = unsafe { self.client.GetFocusedElement() }.ok()?;
        if target.input_focus()? != focus
            || unsafe { element.CurrentProcessId() }.ok()? != target.pid as i32
            || !unsafe { element.CurrentHasKeyboardFocus() }.ok()?.as_bool()
        {
            return None;
        }
        Some((focus, element))
    }

    fn find_focus(
        &self,
        shared: &Shared,
        target: Target,
        point: POINT,
        token: String,
        epoch: u64,
        until: Instant,
    ) -> Result<Option<(Lease, Field)>, &'static str> {
        let stop = until.min(Instant::now() + FOCUS_WAIT);
        loop {
            if !shared.allows(epoch) || Instant::now() >= until {
                return Err(NO_EDIT);
            }
            if let Some((focus, element)) = self.focused(target) {
                if let Some(field) = self.field(target, &element) {
                    if contains(field.rect, point) && target.input_focus() == Some(focus) {
                        return Ok(Some((
                            Lease {
                                target,
                                focus,
                                token,
                                epoch,
                                element,
                            },
                            field,
                        )));
                    }
                }
            }
            if Instant::now() >= stop {
                break;
            }
            std::thread::sleep(Duration::from_millis(18));
        }
        if target.state() == "ready" {
            Ok(None)
        } else {
            Err("Windows 未将所选窗口切到前台。请确认目标未被系统窗口遮挡。")
        }
    }

    fn current_element(&self, lease: &Lease) -> Option<IUIAutomationElement> {
        let (focus, element) = self.focused(lease.target)?;
        if focus != lease.focus
            || !unsafe { self.client.CompareElements(&lease.element, &element) }
                .ok()?
                .as_bool()
        {
            return None;
        }
        Some(element)
    }
}

pub fn attachment_focus_guard(
    target: Target,
    expected: HWND,
) -> Result<impl Fn() -> bool, &'static str> {
    let uia = Uia::open().map_err(|_| "Windows 无法核对粘贴目标的键盘焦点。")?;
    let (focus, element) = uia.focused(target).ok_or(NO_EDIT)?;
    if focus != expected {
        return Err(NO_EDIT);
    }
    if unsafe { element.CurrentIsPassword() }.map_or(true, |flag| flag.as_bool()) {
        return Err("该目标是密码框或无法安全确认。未写入附件。");
    }
    Ok(move || {
        let Some((focus, current)) = uia.focused(target) else {
            return false;
        };
        focus == expected
            && unsafe { uia.client.CompareElements(&element, &current) }
                .is_ok_and(|same| same.as_bool())
            && unsafe { current.CurrentIsPassword() }.is_ok_and(|flag| !flag.as_bool())
    })
}

fn run(shared: &Shared, jobs: Receiver<Job>, output: mpsc::Sender<Reply>) {
    let Ok(_apt) = Apartment::open() else {
        return;
    };
    let Ok(uia) = Uia::open() else {
        return;
    };
    let mut lease = None::<Lease>;
    let mut scanned = None::<Target>;
    let mut next_scan = Instant::now();
    let mut check_focus = Instant::now();
    loop {
        match jobs.recv_timeout(Duration::from_millis(70)) {
            Ok(Job::Tap {
                id,
                token,
                epoch,
                target,
                point,
                until,
            }) => {
                lease = None;
                let result = uia
                    .find_focus(shared, target, point, token, epoch, until)
                    .map(|hit| {
                        hit.map(|(found, field)| {
                            let token = found.token.clone();
                            lease = Some(found);
                            (token, field)
                        })
                    });
                let _ = output.send(Reply::Tap { id, epoch, result });
                check_focus = Instant::now() + Duration::from_millis(260);
                continue;
            }
            Ok(Job::Input {
                id,
                token,
                epoch,
                action,
                text,
                until,
            }) => {
                let mut lost_focus = false;
                let result = if let Some(active) = lease.as_ref().filter(|value| {
                    value.epoch == epoch && value.token == token && shared.allows(epoch)
                }) {
                    if Instant::now() >= until {
                        Err("Windows 输入确认已超时，请核对后再试。")
                    } else if let Some((element, field)) =
                        uia.current_element(active).and_then(|element| {
                            let field = uia.field(active.target, &element)?;
                            Some((element, field))
                        })
                    {
                        inline_edit(
                            active.target,
                            active.focus,
                            action,
                            text,
                            field.newline,
                            field.can_submit,
                            field.password,
                            || {
                                unsafe { element.CurrentHasKeyboardFocus() }
                                    .is_ok_and(|focus| focus.as_bool())
                                    && shared.allows(epoch)
                                    && Instant::now() < until
                            },
                        )
                    } else {
                        lost_focus = true;
                        Err(NO_EDIT)
                    }
                } else {
                    Err(NO_EDIT)
                };
                if lost_focus {
                    lease = None;
                    let _ = output.send(Reply::Cleared(epoch));
                }
                let _ = output.send(Reply::Input(id, result));
                continue;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        let now = Instant::now();
        if let Some(active) = &lease {
            if !shared.allows(active.epoch) {
                lease = None;
            } else if now >= check_focus {
                check_focus = now + Duration::from_millis(260);
                if uia.current_element(active).is_none() {
                    let _ = output.send(Reply::Cleared(active.epoch));
                    lease = None;
                }
            }
        }
        let target = *shared.target.lock().unwrap();
        if scanned != target || now >= next_scan {
            scanned = target;
            next_scan = now + REGION_INTERVAL;
            if let Some(target) = target {
                if output
                    .send(Reply::Regions(target, uia.scan(target)))
                    .is_err()
                {
                    return;
                }
            }
        }
    }
}

fn integer(value: i32) -> VARIANT {
    VARIANT {
        Anonymous: VARIANT_0 {
            Anonymous: ManuallyDrop::new(VARIANT_0_0 {
                vt: VT_I4,
                Anonymous: VARIANT_0_0_0 { lVal: value },
                ..Default::default()
            }),
        },
    }
}

fn hwnd_edit_style(hwnd: HWND) -> Option<isize> {
    if hwnd.0.is_null() {
        return None;
    }
    let mut class = [0_u16; 128];
    let count = unsafe { GetClassNameW(hwnd, &mut class) };
    if count <= 0 {
        return None;
    }
    let class = String::from_utf16_lossy(&class[..count as usize]).to_ascii_lowercase();
    (class == "edit" || class.starts_with("windowsforms10.edit.") || class.starts_with("richedit"))
        .then(|| unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) })
}

fn aria_bool(aria: &str, key: &str) -> Option<bool> {
    let mut begin = 0;
    let mut escaped = false;
    let mut result = None;
    for (index, byte) in aria.bytes().chain([b';']).enumerate() {
        if escaped {
            escaped = false;
        } else if byte == b'\\' {
            escaped = true;
        } else if byte == b';' {
            let field = &aria[begin..index];
            if let Some((_, value)) = field.split_once('=').filter(|(name, _)| *name == key) {
                if result.is_some() {
                    return None;
                }
                result = match value {
                    "true" => Some(true),
                    "false" => Some(false),
                    _ => return None,
                };
            }
            begin = index + 1;
        }
    }
    result
}

fn normalize(frame: RECT, field: Field) -> Option<Region> {
    let left = field.rect.left.max(frame.left);
    let right = field.rect.right.min(frame.right);
    let top = field.rect.top.max(frame.top);
    let bottom = field.rect.bottom.min(frame.bottom);
    if right <= left || bottom <= top {
        return None;
    }
    let w = f64::from(frame.right - frame.left);
    let h = f64::from(frame.bottom - frame.top);
    if w <= 0.0 || h <= 0.0 {
        return None;
    }
    Some(Region {
        x: f64::from(left - frame.left) / w,
        y: f64::from(top - frame.top) / h,
        width: f64::from(right - left) / w,
        height: f64::from(bottom - top) / h,
        multiline: field.newline.available(),
        can_submit: field.can_submit,
        password: field.password,
    })
}

fn contains(rect: RECT, point: POINT) -> bool {
    point.x >= rect.left && point.x < rect.right && point.y >= rect.top && point.y < rect.bottom
}

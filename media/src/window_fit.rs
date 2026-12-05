use std::mem::size_of;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{LPARAM, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow,
};
use windows::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::desktop::Target;

const SETTLE: Duration = Duration::from_millis(160);
const UNSUPPORTED_RATIO: &str = "应用窗口无法达到请求的比例，已保留原布局。";
const LOST_TARGET: &str = "Windows 窗口已关闭、最小化或锁屏，无法调整布局。";
const RESTORE_FAILED: &str = "Windows 未能恢复窗口原来的布局，请核对后再试。";

enum FitError {
    Limited(&'static str),
    Windows(&'static str),
}

impl From<&'static str> for FitError {
    fn from(reason: &'static str) -> Self {
        Self::Windows(reason)
    }
}

pub struct FitResult {
    pub applied: bool,
    pub width: u32,
    pub height: u32,
    pub reason: Option<&'static str>,
}

impl FitResult {
    fn new(bounds: RECT, applied: bool, reason: Option<&'static str>) -> Self {
        let (width, height) = size(bounds);
        Self {
            applied,
            width: width.max(0) as u32,
            height: height.max(0) as u32,
            reason,
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
struct Pose {
    outer: RECT,
    maximized: bool,
}

#[derive(Clone, Copy)]
struct Snapshot {
    pose: Pose,
    visible: RECT,
    placement: WINDOWPLACEMENT,
}

#[derive(Clone, Copy)]
struct Layout {
    target: Target,
    original: Snapshot,
    fitted: Pose,
}

#[derive(Default)]
pub struct WindowFit {
    layout: Option<Layout>,
}

impl WindowFit {
    pub fn active(&self) -> bool {
        self.layout.is_some()
    }

    pub fn forget(&mut self) {
        self.layout = None;
    }

    pub fn observe(&mut self) {
        let Some(layout) = self.layout else {
            return;
        };
        if layout.target.state() != "locked" && pose(layout.target) != Some(layout.fitted) {
            // A local move, resize, maximize or minimize supersedes our layout.
            self.forget();
        }
    }

    pub fn fit(
        &mut self,
        target: Target,
        requested: (u32, u32),
    ) -> Result<FitResult, &'static str> {
        if requested.0 == 0 || requested.1 == 0 {
            return Err("请先让共享画面显示在可用的页面区域。");
        }
        check_target(target)?;
        self.observe();
        let before = snapshot(target)?;
        if ratio_matches(before.visible, requested) {
            return Ok(FitResult::new(before.visible, true, None));
        }
        let prior = self.layout.filter(|layout| layout.target == target);
        let original = prior.map_or(before, |layout| layout.original);
        let mut requested_change = false;
        let applied = fit_target(target, before, requested, &mut requested_change);
        match applied {
            Ok(visible) => {
                let fitted = pose(target).ok_or(LOST_TARGET)?;
                self.layout = Some(Layout {
                    target,
                    original,
                    fitted,
                });
                Ok(FitResult::new(visible, true, None))
            }
            Err(error) => {
                check_target(target)?;
                let limited = matches!(error, FitError::Limited(_));
                let visible = if requested_change || (limited && prior.is_some()) {
                    if let Some(fitted) = pose(target) {
                        self.layout = Some(Layout {
                            target,
                            original,
                            fitted,
                        });
                    }
                    let restored = if limited { original } else { before };
                    let visible = restore_snapshot(target, restored)?;
                    self.layout = if limited { None } else { prior };
                    visible
                } else {
                    before.visible
                };
                match error {
                    FitError::Limited(reason) => Ok(FitResult::new(visible, false, Some(reason))),
                    FitError::Windows(reason) => Err(reason),
                }
            }
        }
    }

    pub fn restore(&mut self) -> Result<(), &'static str> {
        self.observe();
        if let Some(layout) = self.layout {
            restore_snapshot(layout.target, layout.original)?;
            self.forget();
        }
        Ok(())
    }

    pub fn restore_for(&mut self, target: Target) -> Result<FitResult, &'static str> {
        check_target(target)?;
        self.restore()?;
        Ok(FitResult::new(
            target.bounds().ok_or(LOST_TARGET)?,
            false,
            None,
        ))
    }
}

fn check_target(target: Target) -> Result<(), &'static str> {
    if target.allows_input() && matches!(target.state(), "ready" | "background") {
        Ok(())
    } else {
        Err(LOST_TARGET)
    }
}

fn pose(target: Target) -> Option<Pose> {
    if !matches!(target.state(), "ready" | "background") {
        return None;
    }
    let hwnd = target.hwnd();
    let mut outer = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut outer) }.ok()?;
    Some(Pose {
        outer,
        maximized: unsafe { IsZoomed(hwnd).as_bool() },
    })
}

fn snapshot(target: Target) -> Result<Snapshot, &'static str> {
    let pose = pose(target).ok_or(LOST_TARGET)?;
    let visible = target.bounds().ok_or(LOST_TARGET)?;
    let mut placement = WINDOWPLACEMENT {
        length: size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    unsafe { GetWindowPlacement(target.hwnd(), &mut placement) }.map_err(|_| LOST_TARGET)?;
    Ok(Snapshot {
        pose,
        visible,
        placement,
    })
}

fn fit_target(
    target: Target,
    before: Snapshot,
    requested: (u32, u32),
    changed: &mut bool,
) -> Result<RECT, FitError> {
    let hwnd = target.hwnd();
    let style = unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) } as u32;
    if style == 0 {
        return Err("Windows 无法确认应用窗口能否调整宽高。".into());
    }
    if style & WS_THICKFRAME.0 == 0 {
        return Err(FitError::Limited(
            "这个应用窗口不支持调整宽高，已保留原布局。",
        ));
    }
    let mut monitor = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    let handle = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    if !unsafe { GetMonitorInfoW(handle, &mut monitor) }.as_bool() {
        return Err("Windows 无法确认窗口所在显示器的工作区。".into());
    }

    if before.pose.maximized {
        let mut normal = before.placement;
        normal.flags |= WPF_ASYNCWINDOWPLACEMENT;
        normal.showCmd = SW_SHOWNOACTIVATE.0 as u32;
        check_target(target)?;
        unsafe { SetWindowPlacement(hwnd, &normal) }
            .map_err(|_| "Windows 未能将最大化窗口恢复为可调整状态。")?;
        *changed = true;
        poll(target, |current, _| !current.maximized)
            .ok_or("Windows 未能将最大化窗口恢复为可调整状态。")?;
    }
    let current = pose(target).ok_or(LOST_TARGET)?;
    let visible = target.bounds().ok_or(LOST_TARGET)?;
    let limits = track_limits(target, monitor.rcWork)?;
    let outer = destination(current.outer, visible, monitor.rcWork, limits, requested)
        .ok_or(FitError::Limited(UNSUPPORTED_RATIO))?;
    check_target(target)?;
    let (width, height) = size(outer);
    unsafe {
        SetWindowPos(
            hwnd,
            None,
            outer.left,
            outer.top,
            width,
            height,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS,
        )
    }
    .map_err(|_| "Windows 未接受窗口尺寸调整请求。")?;
    *changed = true;
    if let Some(visible) = poll(target, |pose, visible| {
        !pose.maximized && ratio_matches(visible, requested) && inside(visible, monitor.rcWork)
    }) {
        return Ok(visible);
    }
    check_target(target)?;
    if pose(target).ok_or(LOST_TARGET)? != current {
        return Err(FitError::Limited(UNSUPPORTED_RATIO));
    }
    Err("Windows 未能确认窗口尺寸已调整。".into())
}

fn restore_snapshot(target: Target, saved: Snapshot) -> Result<RECT, &'static str> {
    check_target(target)?;
    let mut placement = saved.placement;
    placement.flags |= WPF_ASYNCWINDOWPLACEMENT;
    if !saved.pose.maximized {
        placement.showCmd = SW_SHOWNOACTIVATE.0 as u32;
    }
    unsafe { SetWindowPlacement(target.hwnd(), &placement) }.map_err(|_| RESTORE_FAILED)?;
    poll(target, |pose, visible| {
        pose == saved.pose && size(visible) == size(saved.visible)
    })
    .ok_or(RESTORE_FAILED)
}

fn poll(target: Target, done: impl Fn(Pose, RECT) -> bool) -> Option<RECT> {
    let until = Instant::now() + SETTLE;
    loop {
        let current = pose(target)?;
        let visible = target.bounds()?;
        if done(current, visible) {
            return Some(visible);
        }
        if Instant::now() >= until {
            return None;
        }
        std::thread::sleep(Duration::from_millis(8));
    }
}

fn track_limits(target: Target, work: RECT) -> Result<MINMAXINFO, &'static str> {
    check_target(target)?;
    let hwnd = target.hwnd();
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    let dpi = if dpi == 0 { 96 } else { dpi };
    let (width, height) = size(work);
    let mut limits = MINMAXINFO {
        ptMaxSize: POINT {
            x: width,
            y: height,
        },
        ptMinTrackSize: POINT {
            x: unsafe { GetSystemMetricsForDpi(SM_CXMINTRACK, dpi) },
            y: unsafe { GetSystemMetricsForDpi(SM_CYMINTRACK, dpi) },
        },
        ptMaxTrackSize: POINT {
            x: unsafe { GetSystemMetricsForDpi(SM_CXMAXTRACK, dpi) },
            y: unsafe { GetSystemMetricsForDpi(SM_CYMAXTRACK, dpi) },
        },
        ..Default::default()
    };
    let result = unsafe {
        SendMessageTimeoutW(
            hwnd,
            WM_GETMINMAXINFO,
            WPARAM(0),
            LPARAM((&mut limits as *mut MINMAXINFO) as isize),
            SMTO_ABORTIFHUNG | SMTO_BLOCK | SMTO_ERRORONEXIT,
            90,
            None,
        )
    };
    if result.0 == 0 {
        return Err("应用未及时响应窗口尺寸查询。");
    }
    Ok(limits)
}

fn destination(
    outer: RECT,
    visible: RECT,
    work: RECT,
    limits: MINMAXINFO,
    aspect: (u32, u32),
) -> Option<RECT> {
    let left_margin = (visible.left - outer.left).max(0);
    let right_margin = (outer.right - visible.right).max(0);
    let top_margin = (visible.top - outer.top).max(0);
    let bottom_margin = (outer.bottom - visible.bottom).max(0);
    let margin_width = left_margin + right_margin;
    let margin_height = top_margin + bottom_margin;
    let (mut width, mut height) = size(work);
    if limits.ptMaxTrackSize.x > 0 {
        width = width.min(limits.ptMaxTrackSize.x - margin_width);
    }
    if limits.ptMaxTrackSize.y > 0 {
        height = height.min(limits.ptMaxTrackSize.y - margin_height);
    }
    if width <= 0 || height <= 0 {
        return None;
    }

    let (w, h) = (u64::from(aspect.0), u64::from(aspect.1));
    if (width as u64) * h <= (height as u64) * w {
        height = ((width as u64 * h + w / 2) / w) as i32;
    } else {
        width = ((height as u64 * w + h / 2) / h) as i32;
    }
    if width <= 0
        || height <= 0
        || width + margin_width < limits.ptMinTrackSize.x
        || height + margin_height < limits.ptMinTrackSize.y
    {
        return None;
    }

    let left = visible.left.clamp(work.left, work.right - width);
    let top = visible.top.clamp(work.top, work.bottom - height);
    Some(RECT {
        left: left - left_margin,
        top: top - top_margin,
        right: left + width + right_margin,
        bottom: top + height + bottom_margin,
    })
}

fn inside(bounds: RECT, work: RECT) -> bool {
    bounds.left >= work.left
        && bounds.top >= work.top
        && bounds.right <= work.right
        && bounds.bottom <= work.bottom
}

fn size(bounds: RECT) -> (i32, i32) {
    (bounds.right - bounds.left, bounds.bottom - bounds.top)
}

fn ratio_matches(bounds: RECT, aspect: (u32, u32)) -> bool {
    let (width, height) = size(bounds);
    width > 0
        && height > 0
        && (i64::from(width) * i64::from(aspect.1) - i64::from(height) * i64::from(aspect.0)).abs()
            <= 2 * i64::from(aspect.0.max(aspect.1))
}

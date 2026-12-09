use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
#[cfg(not(target_os = "macos"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    gateway, show_and_focus_main_window, AppState, EVENT_GATEWAY_RESTART_RESULT,
    EVENT_TRAY_NEW_CHAT, EVENT_UPDATER_STATUS,
};

pub const TRAY_ID: &str = "coreblow-tray";
pub const MENU_GATEWAY_STATUS: &str = "tray-gateway-status";
pub const MENU_OPEN_WINDOW: &str = "tray-open-window";
pub const MENU_NEW_CHAT: &str = "tray-new-chat";
pub const MENU_RESTART_GATEWAY: &str = "tray-restart-gateway";
pub const MENU_CHECK_UPDATES: &str = "tray-check-updates";
pub const MENU_QUIT: &str = "tray-quit";

pub fn gateway_status_label(online: bool) -> &'static str {
    if online {
        "CoreBlow Gateway: Online"
    } else {
        "CoreBlow Gateway: Offline"
    }
}

pub fn gateway_tooltip(online: bool) -> &'static str {
    if online {
        "CoreBlow Studio — Gateway Online"
    } else {
        "CoreBlow Studio — Gateway Offline"
    }
}

pub fn update_tray_gateway_status(app: &AppHandle, online: bool) {
    let state = app.state::<AppState>();
    if let Ok(guard) = state.tray_status_item.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_text(gateway_status_label(online));
        }
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(gateway_tooltip(online)));
    }
}

pub fn setup_tray(app: &AppHandle, initial_online: bool) -> tauri::Result<()> {
    let status_item = MenuItemBuilder::with_id(MENU_GATEWAY_STATUS, gateway_status_label(initial_online))
        .enabled(false)
        .build(app)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let open_item = MenuItemBuilder::with_id(MENU_OPEN_WINDOW, "Open CoreBlow").build(app)?;
    let new_chat_item = MenuItemBuilder::with_id(MENU_NEW_CHAT, "New Chat").build(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let restart_item = MenuItemBuilder::with_id(MENU_RESTART_GATEWAY, "Restart Gateway").build(app)?;
    let updates_item = MenuItemBuilder::with_id(MENU_CHECK_UPDATES, "Check for Updates").build(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItemBuilder::with_id(MENU_QUIT, "Quit CoreBlow").build(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[
            &status_item,
            &sep1,
            &open_item,
            &new_chat_item,
            &sep2,
            &restart_item,
            &updates_item,
            &sep3,
            &quit_item,
        ])
        .build()?;

    let state = app.state::<AppState>();
    if let Ok(mut guard) = state.tray_status_item.lock() {
        *guard = Some(status_item);
    }

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip(gateway_tooltip(initial_online))
        .show_menu_on_left_click(cfg!(target_os = "macos"));

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_OPEN_WINDOW => {
                show_and_focus_main_window(app);
            }
            MENU_NEW_CHAT => {
                show_and_focus_main_window(app);
                let _ = app.emit(EVENT_TRAY_NEW_CHAT, ());
            }
            MENU_RESTART_GATEWAY => {
                let handle = app.clone();
                let manager = handle.state::<AppState>().gateway.clone();
                tauri::async_runtime::spawn(async move {
                    let result = tauri::async_runtime::spawn_blocking(move || {
                        gateway::restart_gateway_blocking(&manager)
                    })
                    .await
                    .unwrap_or_else(|_| gateway::GatewayRestartResult {
                        ok: false,
                        managed_by_desktop: false,
                        message: "Failed to restart CoreBlow Gateway.".to_string(),
                    });
                    update_tray_gateway_status(&handle, result.ok);
                    let _ = handle.emit(EVENT_GATEWAY_RESTART_RESULT, &result);
                });
            }
            MENU_CHECK_UPDATES => {
                show_and_focus_main_window(app);
                let state = app.state::<AppState>();
                let next_status = state.check_for_updates();
                let _ = app.emit(EVENT_UPDATER_STATUS, &next_status);
            }
            MENU_QUIT => {
                let state = app.state::<AppState>();
                state.mark_quitting();
                if let Ok(mut guard) = state.gateway.lock() {
                    guard.kill_and_clear();
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            #[cfg(not(target_os = "macos"))]
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_and_focus_main_window(tray.app_handle());
            }
            #[cfg(target_os = "macos")]
            {
                let _ = (tray, event);
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_tray_labels_and_tooltips_matching_electron() {
        assert_eq!(gateway_status_label(true), "CoreBlow Gateway: Online");
        assert_eq!(gateway_status_label(false), "CoreBlow Gateway: Offline");
        assert_eq!(gateway_tooltip(true), "CoreBlow Studio — Gateway Online");
        assert_eq!(gateway_tooltip(false), "CoreBlow Studio — Gateway Offline");
    }
}

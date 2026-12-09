#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#![deny(clippy::all)]

fn main() {
    coreblow_desktop_lib::run();
}

pub mod archive;
pub mod armor;
pub mod cimbar;
pub mod commands;
pub mod container;
pub mod crypto;
pub mod error;
pub mod qr;
pub mod safepath;

pub fn run() {
    tauri::Builder::default()
        // 화면 전송(cimbar)이 묶음으로 나눠 내보내는 컨테이너 바이트.
        .manage(commands::CimbarSlot::default())
        // 방금 묶어 낸 컨테이너가 놓인 자리. 저장 위치를 나중에 묻게 되면서 결과가 먼저
        // 임시 폴더에 앉고, '파일로 저장' 이 여기서 꺼내 옮겨 적는다.
        .manage(commands::PackedSlot::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![
            commands::scan_paths,
            commands::inspect,
            commands::inspect_text,
            commands::pack,
            commands::pack_text,
            commands::save_container,
            commands::cimbar_open,
            commands::cimbar_segment,
            commands::cimbar_close,
            commands::unpack,
            commands::unpack_text,
            commands::copy_container_to_clipboard,
            commands::pick_files_to_pack,
            commands::pick_folders_to_pack,
            commands::pick_container,
            commands::pick_dest_dir,
            commands::pick_save_path,
            commands::reveal,
        ])
        .run(tauri::generate_context!())
        .expect("Packer 창을 띄우지 못했습니다");
}

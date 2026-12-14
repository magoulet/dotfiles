---@diagnostic disable: undefined-global
-- Window and layer rules configuration

-- Ignore maximize requests from all apps
hl.window_rule({
    name  = "suppress-maximize-events",
    match = { class = ".*" },
    suppress_event = "maximize",
})

-- Fix some dragging issues with XWayland
hl.window_rule({
    name  = "fix-xwayland-drags",
    match = {
        class      = "^$",
        title      = "^$",
        xwayland   = true,
        float      = true,
        fullscreen = false,
        pin        = false,
    },
    no_focus = true,
})

-- Hyprland-run windowrule
hl.window_rule({
    name  = "move-hyprland-run",
    match = { class = "hyprland-run" },
    move  = "20 monitor_h-120",
    float = true,
})

-- GnuCash Transaction Import Assistant floating rule
hl.window_rule({
    name  = "gnucash-import-assistant",
    match = {
        title = "^Transaction Import Assistant$",
    },
    float = true,
})

-- Matplotlib figures
hl.window_rule({
    name  = "Matplotlib figures",
    match = {
        title = "^Figure (100|[1-9][0-9]?)",
    },
    float = true,
    center = true,
})

-- Satty
hl.window_rule({
    name  = "Satty",
    match = {
        title = "^[Ss]atty$",
    },
    float = true,
    center = true,
})

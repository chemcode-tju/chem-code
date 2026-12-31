#import "ChemCode.h"

static NSString *const WindowCaption = @"workspace-caption";

@implementation ChemCode (WorkspaceCommands)

- (NSDictionary<NSString *, NSString *> *)toolbarSymbols {
    return @{
        @"sidebar-toggle": @"sidebar.left", @"navigate-back": @"chevron.backward",
        @"navigate-forward": @"chevron.forward", @"quick-new-chat": @"square.and.pencil",
        @"tools-toggle": @"sidebar.right", @"chat-summary-toggle": @"chevron.down",
        @"new-note": @"note.text.badge.plus", @"research-reload": @"arrow.clockwise",
        @"queue-refresh": @"arrow.clockwise", @"wake-refresh": @"arrow.clockwise",
        @"job-board-refresh": @"arrow.clockwise"
    };
}

- (NSArray<NSToolbarItemIdentifier> *)navigationIdentifiers {
    return @[@"sidebar-toggle", @"navigate-back", @"navigate-forward", @"quick-new-chat", @"chat-summary-toggle"];
}

- (NSArray<NSToolbarItemIdentifier> *)toolbarAllowedItemIdentifiers:(NSToolbar *)toolbar {
    return [self.toolbarSymbols.allKeys arrayByAddingObjectsFromArray:@[
        NSToolbarFlexibleSpaceItemIdentifier, WindowCaption, @"queue-host", @"job-board-host", @"wake-scope"
    ]];
}

- (NSArray<NSToolbarItemIdentifier> *)toolbarDefaultItemIdentifiers:(NSToolbar *)toolbar {
    return @[@"sidebar-toggle", @"navigate-back", @"navigate-forward", NSToolbarFlexibleSpaceItemIdentifier];
}

- (void)configureTitleView:(NSControl *)title {
    title.font = [NSFont systemFontOfSize:13 weight:NSFontWeightRegular];
    title.cell.lineBreakMode = NSLineBreakByTruncatingTail;
    [title setContentCompressionResistancePriority:NSLayoutPriorityDefaultLow
                                   forOrientation:NSLayoutConstraintOrientationHorizontal];
    NSLayoutConstraint *limit = [title.widthAnchor constraintLessThanOrEqualToConstant:320];
    limit.active = YES;
    self.toolbarTitleLimit = limit;
}

- (NSToolbarItem *)toolbar:(NSToolbar *)toolbar itemForItemIdentifier:(NSString *)key
 willBeInsertedIntoToolbar:(BOOL)flag {
    NSString *symbol = self.toolbarSymbols[key];
    NSToolbarItem *item;
    if ([key isEqual:WindowCaption]) {
        // A passive title uses the same type as a conversation, without a
        // disclosure affordance or a focusable button behind a modal sheet.
        NSTextField *caption = [NSTextField labelWithString:self.window.title ?: @""];
        [self configureTitleView:caption];
        caption.textColor = [NSColor.labelColor colorWithAlphaComponent:0.82];
        caption.maximumNumberOfLines = 1;
        item = [[NSToolbarItem alloc] initWithItemIdentifier:key];
        item.navigational = YES;
        item.bordered = NO;
        item.autovalidates = NO;
        item.view = caption;
        return item;
    }
    if (symbol) {
        item = [[NSToolbarItem alloc] initWithItemIdentifier:key];
        item.navigational = [self.navigationIdentifiers containsObject:key];
        item.enabled = NO;
        // Keep optical size and weight stable across workspaces without
        // stretching narrow glyphs such as the history arrows.
        NSImageSymbolConfiguration *configuration = [NSImageSymbolConfiguration
            configurationWithPointSize:14 weight:NSFontWeightRegular scale:NSImageSymbolScaleMedium];
        NSImage *image = [NSImage imageWithSystemSymbolName:symbol accessibilityDescription:nil];
        NSImage *configured = [image imageWithSymbolConfiguration:configuration];
        item.image = [key isEqual:@"chat-summary-toggle"] ? configured : ChemToolbarImage(configured);
        item.target = self;
        item.action = @selector(toolbarCommand:);
        if ([key isEqual:@"chat-summary-toggle"]) {
            ChemChatTitleButton *button = [[ChemChatTitleButton alloc] initWithFrame:NSZeroRect];
            button.bordered = NO;
            [self configureTitleView:button];
            button.imagePosition = NSImageRight;
            button.image = [item.image imageWithSymbolConfiguration:
                [NSImageSymbolConfiguration configurationWithPointSize:10 weight:NSFontWeightRegular]];
            button.target = self;
            button.action = @selector(openChatSummary:);
            item.view = button;
        }
    } else {
        item = [[NSMenuToolbarItem alloc] initWithItemIdentifier:key];
    }
    item.bordered = !symbol;
    item.autovalidates = NO;
    return item;
}

- (void)configureScope:(NSMenuToolbarItem *)item data:(NSDictionary *)data {
    NSMenu *menu = [[NSMenu alloc] initWithTitle:data[@"label"]];
    menu.autoenablesItems = NO;
    NSString *current = data[@"label"];
    BOOL filtered = NO;
    for (NSDictionary *choice in data[@"choices"]) {
        NSMenuItem *option = [menu addItemWithTitle:choice[@"text"] action:@selector(chooseScope:) keyEquivalent:@""];
        option.target = self;
        option.enabled = ![choice[@"disabled"] boolValue];
        option.representedObject = @[item.itemIdentifier, choice[@"value"]];
        if ([choice[@"checked"] boolValue]) {
            current = option.title;
            filtered = [choice[@"value"] length] > 0;
            option.state = NSControlStateValueOn;
        }
    }
    item.menu = menu;
    item.image = nil;
    item.tag = filtered;
    item.label = data[@"label"];
    item.toolTip = current.length ? current : data[@"label"];
}

- (void)fitScopeMenu:(NSMenuToolbarItem *)item compact:(BOOL)compact {
    if (compact) {
        if (item.image) return;
        item.title = @"";
        item.showsIndicator = NO;
        item.bordered = NO;
        NSString *symbol = item.tag ? @"line.3.horizontal.decrease.circle.fill" : @"line.3.horizontal.decrease.circle";
        item.image = ChemToolbarImage([NSImage imageWithSystemSymbolName:symbol
                                                accessibilityDescription:item.label]);
        return;
    }
    if (!item.showsIndicator) {
        item.image = nil;
        item.bordered = YES;
        item.showsIndicator = YES;
    }
    NSString *current = item.toolTip;
    item.title = current.length > 18
        ? [[current substringWithRange:[current rangeOfComposedCharacterSequencesForRange:NSMakeRange(0, 16)]]
            stringByAppendingString:@"…"] : current;
}

- (void)fitToolbarItems {
    // Reserve the traffic lights, navigation and both panel toggles before
    // AppKit decides to move controls into the toolbar overflow menu.
    CGFloat width = NSWidth(self.window.frame);
    CGFloat reserved = 310;
    for (NSToolbarItem *item in self.window.toolbar.items) {
        if (![item isKindOfClass:NSMenuToolbarItem.class]) continue;
        BOOL compact = width < 660;
        reserved += compact ? 36 : 270;
        [self fitScopeMenu:(NSMenuToolbarItem *)item compact:compact];
    }
    self.toolbarTitleLimit.constant = MAX(60, MIN(320, width - reserved));
}

- (void)updateToolbar:(NSDictionary *)state {
    NSToolbar *toolbar = self.window.toolbar;
    BOOL blocked = [state[@"blocked"] boolValue];
    self.window.title = [state[@"title"] length] ? state[@"title"] : @"Chem Code";
    NSString *scopeID = @{@"monitor":@"queue-host", @"tasks":@"wake-scope",
                          @"board":@"job-board-host"}[state[@"workspace"]];
    NSMutableArray *ids = [NSMutableArray arrayWithObject:NSToolbarFlexibleSpaceItemIdentifier];
    NSMutableDictionary *models = [NSMutableDictionary dictionary];
    if (scopeID && [state[@"scope"] isKindOfClass:NSDictionary.class]) {
        [ids addObject:scopeID];
        models[scopeID] = state[@"scope"];
    }
    for (NSDictionary *action in state[@"actions"]) {
        NSString *key = action[@"id"];
        if (!self.toolbarSymbols[key] || models[key]) continue;
        if ([key isEqual:@"chat-summary-toggle"] && (blocked || [action[@"disabled"] boolValue])) continue;
        models[key] = action;
        if ([self.navigationIdentifiers containsObject:key]) {
            [ids insertObject:key atIndex:[ids indexOfObject:NSToolbarFlexibleSpaceItemIdentifier]];
        } else {
            [ids addObject:key];
        }
    }
    if (!models[@"chat-summary-toggle"]) {
        [ids insertObject:WindowCaption atIndex:[ids indexOfObject:NSToolbarFlexibleSpaceItemIdentifier]];
    }
    if (![[toolbar.items valueForKey:@"itemIdentifier"] isEqualToArray:ids]) {
        // Keep the navigation items alive when switching pages or opening a dock.
        for (NSUInteger index = 0; index < ids.count; index++) {
            if (index < toolbar.items.count &&
                [toolbar.items[index].itemIdentifier isEqual:ids[index]]) continue;
            NSUInteger oldIndex = [[toolbar.items valueForKey:@"itemIdentifier"] indexOfObject:ids[index]];
            if (oldIndex != NSNotFound) [toolbar removeItemAtIndex:oldIndex];
            [toolbar insertItemWithItemIdentifier:ids[index] atIndex:index];
        }
        while (toolbar.items.count > ids.count) [toolbar removeItemAtIndex:toolbar.items.count - 1];
    }
    self.window.titleVisibility = NSWindowTitleHidden;
    for (NSToolbarItem *item in toolbar.items) {
        if ([item.itemIdentifier isEqual:WindowCaption]) {
            NSTextField *caption = (NSTextField *)item.view;
            caption.stringValue = self.window.title;
            item.label = self.window.title;
            caption.toolTip = self.window.title;
            continue;
        }
        NSDictionary *model = models[item.itemIdentifier];
        if (!model) continue;
        if ([item isKindOfClass:NSMenuToolbarItem.class]) {
            [self configureScope:(NSMenuToolbarItem *)item data:model];
        } else {
            item.label = model[@"label"];
            item.toolTip = item.label;
        }
        item.enabled = !blocked && ![model[@"disabled"] boolValue];
        if ([item.view isKindOfClass:ChemChatTitleButton.class]) {
            ChemChatTitleButton *button = (ChemChatTitleButton *)item.view;
            button.enabled = item.enabled;
            button.title = self.window.title;
            button.toolTip = [NSString stringWithFormat:@"%@ · %@", button.title, item.label];
            [button setAccessibilityLabel:button.toolTip];
        }
    }
    [self fitToolbarItems];
}

- (void)openChatSummary:(NSButton *)button {
    NSRect rect = [button convertRect:button.bounds toView:self.webView];
    CGFloat left = NSMinX(rect) / MAX(0.1, self.webView.pageZoom);
    [self sendCommand:@"chat-summary-toggle" choice:@(left).stringValue fallbackPath:nil];
}

- (void)toolbarCommand:(NSToolbarItem *)sender {
    [self runDesktopCommand:sender.itemIdentifier fallbackPath:nil];
}

- (void)chooseScope:(NSMenuItem *)sender {
    NSArray *choice = sender.representedObject;
    [self sendCommand:choice.firstObject choice:choice.lastObject fallbackPath:nil];
}

- (void)goToWorkspace:(NSMenuItem *)sender {
    [self runDesktopCommand:sender.representedObject fallbackPath:nil];
}

- (void)toggleInspector:(id)sender {
    [self runDesktopCommand:@"tools-toggle" fallbackPath:nil];
}

- (ChemWebView *)activeWebView {
    ChemWebView *keyView = [self webViewForWindow:NSApp.keyWindow];
    return keyView ?: self.webView;
}

- (void)runDesktopCommand:(NSString *)command fallbackPath:(NSString *)fallbackPath {
    [self sendCommand:command choice:@"" fallbackPath:fallbackPath];
}

- (void)sendCommand:(NSString *)command choice:(NSString *)choice fallbackPath:(NSString *)fallbackPath {
    [self.window makeKeyAndOrderFront:nil];
    if (!self.webView) return;
    [self.webView callAsyncJavaScript:@"return Boolean(window.__chemDesktopCommand?.(command, choice))"
        arguments:@{@"command":command, @"choice":choice} inFrame:nil inContentWorld:WKContentWorld.pageWorld
        completionHandler:^(id result, NSError *error) {
        if ((!result || ![result boolValue]) && fallbackPath.length) {
            NSURL *url = [self.origin URLByAppendingPathComponent:fallbackPath];
            [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
        }
    }];
}

- (void)showSettings:(id)sender {
    [self runDesktopCommand:@"settings" fallbackPath:@"settings"];
}

- (NSURL *)monitorApplication {
    NSURL *url = [NSFileManager.defaultManager.homeDirectoryForCurrentUser
        URLByAppendingPathComponent:@"Applications/Chem Code Monitor.app"];
    return [[NSBundle bundleWithURL:url].bundleIdentifier isEqual:@"org.chemcode.monitor"] ? url : nil;
}

- (void)openMonitorAssistant:(id)sender {
    NSURL *app = [self monitorApplication];
    if (!app) { NSBeep(); return; }
    [NSWorkspace.sharedWorkspace openApplicationAtURL:app configuration:NSWorkspaceOpenConfiguration.configuration
        completionHandler:^(NSRunningApplication *application, NSError *error) {
            if (error) dispatch_async(dispatch_get_main_queue(), ^{ NSBeep(); });
        }];
}

- (void)installMonitorAssistant:(NSMenuItem *)sender {
    if (self.monitorInstall) return;
    BOOL updating = self.monitorApplication != nil;
    NSAlert *prompt = [NSAlert new];
    prompt.messageText = updating ? @"更新监控助手？" : @"安装独立监控助手？";
    prompt.informativeText = updating
        ? @"助手将短暂退出，保留已有的监控服务器、刷新间隔和登录偏好。远端作业不受影响。"
        : @"安装到当前用户的「应用程序」，登录时自动启动。请在菜单栏选择要监控的服务器。只有开启自动接续的项目可以唤醒 Chem Code。";
    [prompt addButtonWithTitle:updating ? @"更新" : @"安装"];
    [prompt addButtonWithTitle:@"取消"];
    [prompt beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse response) {
        if (response != NSAlertFirstButtonReturn || self.monitorInstall) return;
        NSTask *task = [NSTask new];
        NSURL *resources = NSBundle.mainBundle.resourceURL;
        task.executableURL = [resources URLByAppendingPathComponent:@"Python/bin/python3.11"];
        task.arguments = @[@"-I", @"-B", [resources URLByAppendingPathComponent:@"install_macos_monitor.py"].path];
        task.environment = @{@"PATH":@"/usr/bin:/bin:/usr/sbin:/sbin", @"HOME":NSHomeDirectory()};
        task.standardInput = NSFileHandle.fileHandleWithNullDevice;
        self.monitorInstall = task;
        sender.title = updating ? @"正在更新监控助手…" : @"正在安装监控助手…";
        void (^finish)(BOOL) = ^(BOOL success) {
            self.monitorInstall = nil;
            BOOL installed = self.monitorApplication != nil;
            sender.title = installed ? @"更新监控助手…" : @"安装监控助手…";
            if (success && installed) {
                if (!updating) {
                    NSInteger index = [sender.menu indexOfItem:sender];
                    NSMenuItem *open = [sender.menu insertItemWithTitle:@"打开监控助手…"
                        action:@selector(openMonitorAssistant:) keyEquivalent:@"" atIndex:index];
                    open.target = self;
                }
                [self openMonitorAssistant:nil];
                return;
            }
            NSAlert *error = [NSAlert new];
            error.messageText = @"未能安装监控助手";
            error.informativeText = @"如果已手动打开助手，请先从菜单栏退出，再检查工作区和登录项权限后重试。";
            [error beginSheetModalForWindow:self.window completionHandler:nil];
        };
        task.terminationHandler = ^(NSTask *finished) {
            dispatch_async(dispatch_get_main_queue(), ^{ finish(finished.terminationStatus == 0); });
        };
        if (![task launchAndReturnError:nil]) {
            task.terminationHandler = nil;
            finish(NO);
        }
    }];
}

- (void)newConversation:(id)sender {
    [self runDesktopCommand:@"new-chat" fallbackPath:@""];
}

- (void)toggleSidebar:(id)sender {
    [self runDesktopCommand:@"toggle-sidebar" fallbackPath:nil];
}

- (void)reloadPage:(id)sender {
    ChemWebView *view = [self activeWebView];
    if (![self confirmDisconnect:view.terminalConnections]) return;
    view.terminalConnections = 0;
    [view reload];
}

- (void)zoomIn:(id)sender {
    ChemWebView *view = [self activeWebView];
    if (!view) return;
    view.pageZoom = MIN(1.6, round((view.pageZoom + 0.1) * 10.0) / 10.0);
}

- (void)zoomOut:(id)sender {
    ChemWebView *view = [self activeWebView];
    if (!view) return;
    view.pageZoom = MAX(0.7, round((view.pageZoom - 0.1) * 10.0) / 10.0);
}

- (void)zoomReset:(id)sender {
    ChemWebView *view = [self activeWebView];
    if (view) view.pageZoom = 1.0;
}

- (void)showData:(id)sender {
    if (self.dataDirectory) [NSWorkspace.sharedWorkspace openURL:self.dataDirectory];
}

- (void)chooseDataLocation:(id)sender {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = NO;
    panel.canChooseDirectories = YES;
    panel.canCreateDirectories = YES;
    panel.prompt = @"选择上一级文件夹";
    panel.directoryURL = [self.dataDirectory URLByDeletingLastPathComponent];
    panel.message = @"下次打开时，Chem Code 会使用所选文件夹里的独立工作区。现有数据会留在原位置。";
    [self.window makeKeyAndOrderFront:nil];
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        if (result != NSModalResponseOK) return;
        NSFileManager *files = NSFileManager.defaultManager;
        NSURL *location = [[panel.URL URLByAppendingPathComponent:@"Chem Code" isDirectory:YES]
            URLByResolvingSymlinksInPath];
        for (NSString *component in location.pathComponents) {
            if ([component caseInsensitiveCompare:@"archive"] == NSOrderedSame) {
                [self showLocationMessage:@"请选择 archive 目录之外的位置。"];
                return;
            }
        }
        NSError *error = nil;
        if (![files createDirectoryAtURL:location withIntermediateDirectories:YES
                              attributes:@{NSFilePosixPermissions: @0700} error:&error]) {
            [NSApp presentError:error];
            return;
        }
        NSDictionary *attributes = [files attributesOfItemAtPath:location.path error:&error];
        if (!attributes) {
            [NSApp presentError:error];
            return;
        }
        if ([attributes[NSFileOwnerAccountID] unsignedIntValue] != getuid()
            || ([attributes[NSFilePosixPermissions] unsignedIntValue] & 0077) != 0) {
            [self showLocationMessage:@"请选择当前 macOS 用户独占的文件夹。"];
            return;
        }
        [NSUserDefaults.standardUserDefaults setObject:location.path forKey:WorkspaceLocationKey];
        [self showLocationMessage:@"新位置已保存，下次打开 Chem Code 时生效。"];
    }];
}

- (void)restoreDataLocation:(id)sender {
    [NSUserDefaults.standardUserDefaults removeObjectForKey:WorkspaceLocationKey];
    [self showLocationMessage:@"下次打开时使用「应用程序支持」里的默认工作区。"];
}

- (void)showLocationMessage:(NSString *)message {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = message;
    [alert beginSheetModalForWindow:self.window completionHandler:nil];
}

- (NSMenu *)addMenu:(NSString *)title to:(NSMenu *)bar {
    NSMenuItem *item = [[NSMenuItem alloc] init];
    item.submenu = [[NSMenu alloc] initWithTitle:title];
    [bar addItem:item];
    return item.submenu;
}

- (void)installMenus {
    NSMenu *bar = [[NSMenu alloc] init];
    NSMenu *app = [self addMenu:@"Chem Code" to:bar];
    [app addItemWithTitle:@"关于 Chem Code" action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
    [app addItem:NSMenuItem.separatorItem];
    [app addItemWithTitle:@"设置…" action:@selector(showSettings:) keyEquivalent:@","].target = self;
    [app addItemWithTitle:@"打开数据目录" action:@selector(showData:) keyEquivalent:@""].target = self;
    if (!self.sharedDirectory) {
        [app addItemWithTitle:@"更改工作区位置…" action:@selector(chooseDataLocation:) keyEquivalent:@""].target = self;
        [app addItemWithTitle:@"恢复默认工作区位置" action:@selector(restoreDataLocation:) keyEquivalent:@""].target = self;
    }
    [app addItem:NSMenuItem.separatorItem];
    [app addItemWithTitle:@"隐藏 Chem Code" action:@selector(hide:) keyEquivalent:@"h"].target = NSApp;
    NSMenuItem *hideOthers = [app addItemWithTitle:@"隐藏其他" action:@selector(hideOtherApplications:) keyEquivalent:@"h"];
    hideOthers.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagOption;
    hideOthers.target = NSApp;
    [app addItemWithTitle:@"全部显示" action:@selector(unhideAllApplications:) keyEquivalent:@""].target = NSApp;
    [app addItem:NSMenuItem.separatorItem];
    [app addItemWithTitle:@"退出 Chem Code" action:@selector(terminate:) keyEquivalent:@"q"];

    NSMenu *file = [self addMenu:@"文件" to:bar];
    [file addItemWithTitle:@"新聊天" action:@selector(newConversation:) keyEquivalent:@"n"].target = self;
    if (self.sharedDirectory) {
        [file addItemWithTitle:@"在浏览器中打开" action:@selector(openLocalBrowser:) keyEquivalent:@""].target = self;
    }
    [file addItem:NSMenuItem.separatorItem];
    [file addItemWithTitle:@"关闭窗口" action:@selector(performClose:) keyEquivalent:@"w"];

    NSMenu *edit = [self addMenu:@"编辑" to:bar];
    [edit addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
    [edit addItemWithTitle:@"重做" action:@selector(redo:) keyEquivalent:@"z"].keyEquivalentModifierMask =
        NSEventModifierFlagCommand | NSEventModifierFlagShift;
    [edit addItem:NSMenuItem.separatorItem];
    [edit addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [edit addItemWithTitle:@"复制" action:@selector(copy:) keyEquivalent:@"c"];
    [edit addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [edit addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];

    NSMenu *view = [self addMenu:@"显示" to:bar];
    [view addItemWithTitle:@"切换侧边栏" action:@selector(toggleSidebar:) keyEquivalent:@"b"].target = self;
    NSMenuItem *inspector = [view addItemWithTitle:@"切换研究面板" action:@selector(toggleInspector:) keyEquivalent:@"i"];
    inspector.target = self;
    inspector.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagOption;
    NSMenuItem *shortcuts = [view addItemWithTitle:@"键盘快捷键…" action:@selector(goToWorkspace:) keyEquivalent:@"/"];
    shortcuts.target = self;
    shortcuts.representedObject = @"shortcuts";
    [view addItem:NSMenuItem.separatorItem];
    [view addItemWithTitle:@"重新加载" action:@selector(reloadPage:) keyEquivalent:@"r"].target = self;
    [view addItem:NSMenuItem.separatorItem];
    [view addItemWithTitle:@"实际大小" action:@selector(zoomReset:) keyEquivalent:@"0"].target = self;
    [view addItemWithTitle:@"放大" action:@selector(zoomIn:) keyEquivalent:@"+"].target = self;
    [view addItemWithTitle:@"缩小" action:@selector(zoomOut:) keyEquivalent:@"-"].target = self;
    [view addItem:NSMenuItem.separatorItem];
    NSMenuItem *fullScreen = [view addItemWithTitle:@"进入全屏幕" action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
    fullScreen.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagControl;

    NSMenu *go = [self addMenu:@"前往" to:bar];
    NSArray *titles = @[@"对话", @"研究台账", @"作业监控", @"监控任务", @"作业看板", @"科研记忆"];
    NSArray *commands = @[@"chat", @"research", @"monitor", @"tasks", @"board", @"memory"];
    for (NSUInteger idx = 0; idx < titles.count; idx++) {
        NSMenuItem *item = [go addItemWithTitle:titles[idx] action:@selector(goToWorkspace:)
            keyEquivalent:@(idx + 1).stringValue];
        item.target = self;
        item.representedObject = [@"workspace-" stringByAppendingString:commands[idx]];
    }

    [go addItem:NSMenuItem.separatorItem];
    NSArray *toolTitles = @[@"搜索对话与命令…", @"常用提示词…", @"研究摘录…", @"导出对话…", @"服务器终端…"];
    NSArray *toolActions = @[@"search", @"prompts", @"marks", @"export", @"terminal"];
    NSArray *toolKeys = @[@"P", @"?", @"B", @"E", @"t"];
    for (NSUInteger idx = 0; idx < toolActions.count; idx++) {
        NSMenuItem *item = [go addItemWithTitle:toolTitles[idx] action:@selector(goToWorkspace:)
            keyEquivalent:toolKeys[idx]];
        item.target = self;
        item.representedObject = toolActions[idx];
        item.keyEquivalentModifierMask = NSEventModifierFlagCommand |
            (idx == 4 ? NSEventModifierFlagOption : NSEventModifierFlagShift);
    }

    BOOL installed = [self monitorApplication] != nil;
    BOOL bundled = [NSBundle.mainBundle URLForResource:@"ChemCodeMonitor" withExtension:@"zip"] != nil;
    if (installed || bundled) [go addItem:NSMenuItem.separatorItem];
    if (installed) {
        [go addItemWithTitle:@"打开监控助手…" action:@selector(openMonitorAssistant:) keyEquivalent:@""].target = self;
    }
    if (bundled) {
        [go addItemWithTitle:installed ? @"更新监控助手…" : @"安装监控助手…"
            action:@selector(installMonitorAssistant:) keyEquivalent:@""].target = self;
    }
    NSMenu *windows = [self addMenu:@"窗口" to:bar];
    [windows addItemWithTitle:@"最小化" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    [windows addItemWithTitle:@"缩放" action:@selector(performZoom:) keyEquivalent:@""];
    [windows addItem:NSMenuItem.separatorItem];
    [windows addItemWithTitle:@"全部置于顶层" action:@selector(arrangeInFront:) keyEquivalent:@""].target = NSApp;
    NSApp.windowsMenu = windows;
    NSApp.mainMenu = bar;
}

@end

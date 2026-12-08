/*
 * macOS shell for Markdown Viewer: AppKit window + WKWebView tabs.
 *
 * The Rust side (src/macos/) owns documents, dirty state and the save pipeline.
 * This file owns the native chrome: a flat header, a tab strip, the menu bar,
 * the open/save panels, alerts, file watching and the WebKit plumbing.
 */

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <dispatch/dispatch.h>
#import <fcntl.h>
#import <unistd.h>

#import "shell.h"

#define MDV_WIN 1
#define MDV_HEADER_HEIGHT 44.0
#define MDV_TAB_BAR_HEIGHT 34.0

#if !__has_feature(objc_arc)
#error "This file must be compiled with -fobjc-arc"
#endif

@class MDVTab;
@class MDVWindow;
@class MDVAppDelegate;
@class MDVScriptHandler;

static BOOL gDebug = NO;

/* ------------------------------------------------------------------------- *
 * Colours
 * ------------------------------------------------------------------------- */

static NSColor *MDVColorRGB(CGFloat r, CGFloat g, CGFloat b) {
    return [NSColor colorWithSRGBRed:r / 255.0 green:g / 255.0 blue:b / 255.0 alpha:1.0];
}

static NSColor *MDVBackground(BOOL dark) {
    return dark ? MDVColorRGB(14, 17, 22) : MDVColorRGB(255, 255, 255);
}

static NSColor *MDVForeground(BOOL dark) {
    return dark ? MDVColorRGB(230, 237, 243) : MDVColorRGB(27, 31, 36);
}

static NSColor *MDVMuted(BOOL dark) {
    return dark ? MDVColorRGB(154, 164, 174) : MDVColorRGB(87, 96, 106);
}

static NSColor *MDVGroup(BOOL dark) {
    return dark ? [NSColor colorWithSRGBRed:1 green:1 blue:1 alpha:0.10]
                : [NSColor colorWithSRGBRed:0 green:0 blue:0 alpha:0.07];
}

static NSColor *MDVColorFromHex(NSString *hex) {
    NSString *value = hex ?: @"#ffffff";
    if ([value hasPrefix:@"#"]) {
        value = [value substringFromIndex:1];
    }
    unsigned int packed = 0;
    if (value.length == 6) {
        NSScanner *scanner = [NSScanner scannerWithString:value];
        if ([scanner scanHexInt:&packed]) {
            return MDVColorRGB((packed >> 16) & 0xFF, (packed >> 8) & 0xFF, packed & 0xFF);
        }
    }
    return [NSColor whiteColor];
}

static NSString *MDVString(const char *value) {
    return value ? [NSString stringWithUTF8String:value] : nil;
}

/* ------------------------------------------------------------------------- *
 * Drawing helpers
 * ------------------------------------------------------------------------- */

@interface MDVBackgroundView : NSView
@property (nonatomic, strong) NSColor *fillColor;
@end

@implementation MDVBackgroundView
- (void)setFillColor:(NSColor *)fillColor {
    _fillColor = fillColor;
    self.needsDisplay = YES;
}
- (void)drawRect:(NSRect)dirtyRect {
    [self.fillColor setFill];
    NSRectFill(self.bounds);
}
@end

/* ------------------------------------------------------------------------- *
 * Web view that accepts files dragged from Finder
 * ------------------------------------------------------------------------- */

@interface MDVWebView : WKWebView
@end

@implementation MDVWebView
- (instancetype)initWithFrame:(NSRect)frame configuration:(WKWebViewConfiguration *)configuration {
    self = [super initWithFrame:frame configuration:configuration];
    if (self) {
        [self registerForDraggedTypes:@[ NSPasteboardTypeFileURL ]];
        self.allowsMagnification = NO;
        self.allowsBackForwardNavigationGestures = NO;
    }
    return self;
}

- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)sender {
    NSArray<NSURL *> *urls = [sender.draggingPasteboard
        readObjectsForClasses:@[ NSURL.class ]
                     options:@{NSPasteboardURLReadingFileURLsOnlyKey : @YES}];
    return urls.count > 0 ? NSDragOperationCopy : NSDragOperationNone;
}

- (BOOL)performDragOperation:(id<NSDraggingInfo>)sender {
    NSArray<NSURL *> *urls = [sender.draggingPasteboard
        readObjectsForClasses:@[ NSURL.class ]
                     options:@{NSPasteboardURLReadingFileURLsOnlyKey : @YES}];
    BOOL handled = NO;
    for (NSURL *url in urls) {
        if (!url.isFileURL) {
            continue;
        }
        mdv_rust_open_uri(url.absoluteString.UTF8String);
        handled = YES;
    }
    return handled;
}
@end

/* ------------------------------------------------------------------------- *
 * One document tab: a WKWebView plus its tab-strip item
 * ------------------------------------------------------------------------- */

@interface MDVTab : NSObject <WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, assign) uint64_t winId;
@property (nonatomic, assign) uint64_t tabId;
@property (nonatomic, strong) MDVWebView *webView;
@property (nonatomic, strong) MDVScriptHandler *handler;
@property (nonatomic, copy) NSString *indexURI;
@property (nonatomic, assign) BOOL ready;
@property (nonatomic, assign) BOOL dirty;
@property (nonatomic, copy) NSString *displayTitle;
@property (nonatomic, strong) NSView *tabItem;
@property (nonatomic, strong) NSButton *tabButton;
@property (nonatomic, strong) NSButton *closeButton;
@property (nonatomic, strong) dispatch_source_t watcher;
@property (nonatomic, strong) dispatch_block_t pendingCheck;
- (void)loadURI:(NSString *)uri;
- (void)evaluate:(NSString *)script request:(uint64_t)req returnString:(BOOL)returnString;
- (void)watchPath:(NSString *)path;
- (void)unwatch;
@end

/* ------------------------------------------------------------------------- *
 * Weak script-message handler (avoids WKUserContentController retain cycles)
 * ------------------------------------------------------------------------- */

@interface MDVScriptHandler : NSObject <WKScriptMessageHandler>
@property (nonatomic, weak) MDVTab *tab;
@end

@implementation MDVScriptHandler
- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message {
    MDVTab *tab = self.tab;
    if (!tab) {
        return;
    }
    id body = message.body;
    if (![NSJSONSerialization isValidJSONObject:body]) {
        return;
    }
    NSData *data = [NSJSONSerialization dataWithJSONObject:body options:0 error:NULL];
    if (!data) {
        return;
    }
    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    mdv_rust_bridge(tab.winId, tab.tabId, json.UTF8String);
}
@end

@implementation MDVTab

- (instancetype)initWithWindow:(uint64_t)win tab:(uint64_t)tab indexURI:(NSString *)uri {
    self = [super init];
    if (!self) {
        return nil;
    }
    self.winId = win;
    self.tabId = tab;
    self.indexURI = uri ?: @"";
    self.displayTitle = @"Welcome";

    WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
    configuration.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
    WKUserContentController *controller = [[WKUserContentController alloc] init];
    if (gDebug) {
        fprintf(stderr, "mdview: creating tab %llu\n", (unsigned long long)tab);
    }
    self.handler = [[MDVScriptHandler alloc] init];
    self.handler.tab = self;
    [controller addScriptMessageHandler:self.handler name:@"bridge"];
    configuration.userContentController = controller;

    self.webView = [[MDVWebView alloc] initWithFrame:NSMakeRect(0, 0, 900, 700)
                                       configuration:configuration];
    self.webView.translatesAutoresizingMaskIntoConstraints = NO;
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    self.webView.hidden = YES;
    if (@available(macOS 12.0, *)) {
        self.webView.underPageBackgroundColor = MDVBackground(NO);
    }
    return self;
}

- (void)dealloc {
    [self unwatch];
}

- (void)loadURI:(NSString *)uri {
    self.indexURI = uri ?: @"";
    NSURL *url = [NSURL URLWithString:self.indexURI];
    if (gDebug) {
        fprintf(stderr, "mdview: loadURI %s\n", self.indexURI.UTF8String);
    }
    if (!url) {
        return;
    }
    // Documents may reference images and files next to them, so the UI needs
    // read access to the whole filesystem. Navigation away from the shell is
    // still intercepted by the navigation delegate below.
    NSURL *readRoot = [NSURL fileURLWithPath:@"/" isDirectory:YES];
    [self.webView loadFileURL:url allowingReadAccessToURL:readRoot];
}

- (void)evaluate:(NSString *)script request:(uint64_t)req returnString:(BOOL)returnString {
    [self.webView evaluateJavaScript:script
                   completionHandler:^(id result, NSError *error) {
                       if (error) {
                           if (gDebug) {
                               fprintf(stderr, "mdview: JS failed: %s\n", error.localizedDescription.UTF8String);
                           }
                           mdv_rust_js_result(req, NULL, 0);
                           return;
                       }
                       NSString *value = nil;
                       if ([result isKindOfClass:[NSString class]]) {
                           value = (NSString *)result;
                       } else if (returnString && result != nil && result != (id)[NSNull null]) {
                           value = [result description];
                       }
                       mdv_rust_js_result(req, value.UTF8String, 1);
                   }];
}

- (void)watchPath:(NSString *)path {
    [self unwatch];
    if (path.length == 0) {
        return;
    }
    int fd = open(path.fileSystemRepresentation, O_EVTONLY);
    if (fd < 0) {
        return;
    }
    dispatch_source_t source = dispatch_source_create(
        DISPATCH_SOURCE_TYPE_VNODE, (uintptr_t)fd,
        DISPATCH_VNODE_WRITE | DISPATCH_VNODE_EXTEND | DISPATCH_VNODE_DELETE |
            DISPATCH_VNODE_RENAME | DISPATCH_VNODE_ATTRIB,
        dispatch_get_main_queue());
    __weak MDVTab *weakSelf = self;
    dispatch_source_set_event_handler(source, ^{
        MDVTab *tab = weakSelf;
        if (!tab) {
            return;
        }
        if (tab.pendingCheck) {
            dispatch_block_cancel(tab.pendingCheck);
            tab.pendingCheck = nil;
        }
        uint64_t win = tab.winId;
        uint64_t identifier = tab.tabId;
        __weak MDVTab *innerWeak = tab;
        dispatch_block_t check = dispatch_block_create(DISPATCH_BLOCK_INHERIT_QOS_CLASS, ^{
            MDVTab *inner = innerWeak;
            if (!inner) {
                return;
            }
            inner.pendingCheck = nil;
            mdv_rust_file_changed(win, identifier);
        });
        tab.pendingCheck = check;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(350 * NSEC_PER_MSEC)),
                       dispatch_get_main_queue(), check);
    });
    dispatch_source_set_cancel_handler(source, ^{
        close(fd);
    });
    dispatch_resume(source);
    self.watcher = source;
}

- (void)unwatch {
    if (self.pendingCheck) {
        dispatch_block_cancel(self.pendingCheck);
        self.pendingCheck = nil;
    }
    if (self.watcher) {
        dispatch_source_cancel(self.watcher);
        self.watcher = nil;
    }
}

/* -- WKNavigationDelegate -------------------------------------------------- */

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSURL *url = navigationAction.request.URL;
    NSString *absolute = url.absoluteString ?: @"";
    NSString *expected = self.indexURI ?: @"";

    if (absolute.length == 0) {
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    if ([absolute isEqualToString:expected]) {
        // Only the very first load of the UI shell is a real navigation.
        decisionHandler(self.ready ? WKNavigationActionPolicyCancel : WKNavigationActionPolicyAllow);
        return;
    }
    if (expected.length > 0 && [absolute hasPrefix:[expected stringByAppendingString:@"#"]]) {
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }

    decisionHandler(WKNavigationActionPolicyCancel);
    mdv_rust_open_uri(absolute.UTF8String);
}

- (WKWebView *)webView:(WKWebView *)webView
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)navigationAction
                    windowFeatures:(WKWindowFeatures *)windowFeatures {
    NSURL *url = navigationAction.request.URL;
    if (url) {
        mdv_rust_open_uri(url.absoluteString.UTF8String);
    }
    return nil;
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    NSString *current = webView.URL.absoluteString ?: @"";
    NSString *normalizedCurrent = [webView.URL.URLByStandardizingPath absoluteString] ?: current;
    NSString *normalizedIndex = [[NSURL URLWithString:self.indexURI].URLByStandardizingPath absoluteString]
        ?: self.indexURI;
    BOOL matches = [current isEqualToString:self.indexURI] ||
                   [normalizedCurrent isEqualToString:normalizedIndex];
    if (gDebug) {
        fprintf(stderr, "mdview: didFinishNavigation %s (expected %s)\n", current.UTF8String,
                self.indexURI.UTF8String);
    }
    if (!matches || self.ready) {
        return;
    }
    self.ready = YES;
    mdv_rust_tab_ready(self.winId, self.tabId);
}

- (void)webView:(WKWebView *)webView
    didFailProvisionalNavigation:(WKNavigation *)navigation
                       withError:(NSError *)error {
    [self reportLoadFailure:error];
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (self.ready) {
        return;
    }
    [self reportLoadFailure:error];
}

- (void)reportLoadFailure:(NSError *)error {
    NSURL *failingURL = error.userInfo[NSURLErrorFailingURLErrorKey];
    NSString *failing = failingURL.absoluteString ?: self.indexURI;
    if (gDebug) {
        fprintf(stderr, "mdview: load failure %s: %s\n", failing.UTF8String,
                error.localizedDescription.UTF8String);
    }
    if (failing.length == 0 || ![failing hasPrefix:@"file:"]) {
        return;
    }
    NSString *message = [NSString stringWithFormat:@"%@\n\n%@", failing,
                                                   error.localizedDescription ?: @"Could not load the interface"];
    mdv_rust_tab_failed(self.winId, self.tabId, message.UTF8String);
}

/* -- WKUIDelegate ---------------------------------------------------------- */

- (void)webView:(WKWebView *)webView
    runJavaScriptAlertPanelWithMessage:(NSString *)message
                      initiatedByFrame:(WKFrameInfo *)frame
                     completionHandler:(void (^)(void))completionHandler {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = message;
    [alert addButtonWithTitle:@"OK"];
    [alert beginSheetModalForWindow:webView.window
                  completionHandler:^(NSModalResponse response) {
                      (void)response;
                      completionHandler();
                  }];
}

@end

/* ------------------------------------------------------------------------- *
 * Window: header + tab strip + content area
 * ------------------------------------------------------------------------- */

@interface MDVWindow : NSObject <NSWindowDelegate>
@property (nonatomic, assign) uint64_t winId;
@property (nonatomic, strong) NSWindow *window;
@property (nonatomic, strong) NSView *root;
@property (nonatomic, strong) MDVBackgroundView *header;
@property (nonatomic, strong) MDVBackgroundView *tabBar;
@property (nonatomic, strong) NSStackView *tabStack;
@property (nonatomic, strong) NSView *content;
@property (nonatomic, strong) NSButton *openButton;
@property (nonatomic, strong) NSButton *saveButton;
@property (nonatomic, strong) NSButton *themeButton;
@property (nonatomic, strong) NSSegmentedControl *modeControl;
@property (nonatomic, strong) NSMutableDictionary<NSNumber *, MDVTab *> *tabs;
@property (nonatomic, strong) NSMutableArray<NSNumber *> *tabOrder;
@property (nonatomic, assign) uint64_t activeTab;
@property (nonatomic, assign) BOOL forceClose;
@property (nonatomic, assign) BOOL dark;
@property (nonatomic, assign) BOOL hasDoc;
@property (nonatomic, assign) BOOL hasPath;
@property (nonatomic, strong) NSLayoutConstraint *contentTopToTabs;
@property (nonatomic, strong) NSLayoutConstraint *contentTopToHeader;
- (instancetype)initWithId:(uint64_t)win;
- (void)addTabWithId:(uint64_t)tab indexURI:(NSString *)uri;
- (void)removeTabWithId:(uint64_t)tab;
- (void)selectTabWithId:(uint64_t)tab;
- (void)applyTheme:(NSString *)theme;
- (void)syncMode:(NSString *)mode;
@end

@implementation MDVWindow

- (instancetype)initWithId:(uint64_t)win {
    self = [super init];
    if (!self) {
        return nil;
    }
    self.winId = win;
    self.tabs = [NSMutableDictionary dictionary];
    self.tabOrder = [NSMutableArray array];
    self.dark = mdv_system_is_dark() != 0;

    NSRect frame = NSMakeRect(0, 0, 1180, 800);
    NSWindowStyleMask mask = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                             NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable;
    self.window = [[NSWindow alloc] initWithContentRect:frame
                                              styleMask:mask
                                                backing:NSBackingStoreBuffered
                                                  defer:NO];
    self.window.title = @"Markdown Viewer";
    self.window.minSize = NSMakeSize(620, 460);
    self.window.delegate = self;
    self.window.releasedWhenClosed = NO;
    self.window.backgroundColor = MDVBackground(self.dark);
    [self.window center];
    [self.window setFrameAutosaveName:@"MarkdownViewerMainWindow"];

    self.root = [[NSView alloc] initWithFrame:frame];
    self.window.contentView = self.root;

    self.header = [[MDVBackgroundView alloc] initWithFrame:NSZeroRect];
    self.header.translatesAutoresizingMaskIntoConstraints = NO;
    self.header.fillColor = MDVBackground(self.dark);
    [self.root addSubview:self.header];

    self.tabBar = [[MDVBackgroundView alloc] initWithFrame:NSZeroRect];
    self.tabBar.translatesAutoresizingMaskIntoConstraints = NO;
    self.tabBar.fillColor = MDVBackground(self.dark);
    self.tabBar.hidden = YES;
    [self.root addSubview:self.tabBar];

    self.tabStack = [[NSStackView alloc] initWithFrame:NSZeroRect];
    self.tabStack.translatesAutoresizingMaskIntoConstraints = NO;
    self.tabStack.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    self.tabStack.distribution = NSStackViewDistributionFillEqually;
    self.tabStack.spacing = 4;
    [self.tabBar addSubview:self.tabStack];

    self.content = [[NSView alloc] initWithFrame:NSZeroRect];
    self.content.translatesAutoresizingMaskIntoConstraints = NO;
    [self.root addSubview:self.content];

    self.openButton = [self makeTextButton:@"Open" tooltip:@"Open file (⌘O)" action:@selector(openClicked:)];
    self.saveButton = [self makeTextButton:@"Save" tooltip:@"Save (⌘S)" action:@selector(saveClicked:)];
    self.saveButton.enabled = NO;
    [self.header addSubview:self.openButton];
    [self.header addSubview:self.saveButton];

    self.modeControl = [NSSegmentedControl segmentedControlWithLabels:@[ @"Edit", @"Split", @"Preview" ]
                                                        trackingMode:NSSegmentSwitchTrackingSelectOne
                                                              target:self
                                                              action:@selector(modeChanged:)];
    self.modeControl.translatesAutoresizingMaskIntoConstraints = NO;
    self.modeControl.controlSize = NSControlSizeSmall;
    self.modeControl.selectedSegment = 1;
    [self.header addSubview:self.modeControl];

    self.themeButton = [NSButton buttonWithImage:[self themeSymbol:self.dark]
                                          target:self
                                          action:@selector(themeClicked:)];
    self.themeButton.bordered = NO;
    self.themeButton.translatesAutoresizingMaskIntoConstraints = NO;
    self.themeButton.toolTip = self.dark ? @"Switch to light theme (⇧⌘D)" : @"Switch to dark theme (⇧⌘D)";
    [self.header addSubview:self.themeButton];

    self.contentTopToTabs = [self.content.topAnchor constraintEqualToAnchor:self.tabBar.bottomAnchor];
    self.contentTopToHeader = [self.content.topAnchor constraintEqualToAnchor:self.header.bottomAnchor];
    self.contentTopToTabs.active = NO;

    [NSLayoutConstraint activateConstraints:@[
        [self.header.topAnchor constraintEqualToAnchor:self.root.topAnchor],
        [self.header.leadingAnchor constraintEqualToAnchor:self.root.leadingAnchor],
        [self.header.trailingAnchor constraintEqualToAnchor:self.root.trailingAnchor],
        [self.header.heightAnchor constraintEqualToConstant:MDV_HEADER_HEIGHT],

        [self.tabBar.topAnchor constraintEqualToAnchor:self.header.bottomAnchor],
        [self.tabBar.leadingAnchor constraintEqualToAnchor:self.root.leadingAnchor],
        [self.tabBar.trailingAnchor constraintEqualToAnchor:self.root.trailingAnchor],
        [self.tabBar.heightAnchor constraintEqualToConstant:MDV_TAB_BAR_HEIGHT],

        [self.content.leadingAnchor constraintEqualToAnchor:self.root.leadingAnchor],
        [self.content.trailingAnchor constraintEqualToAnchor:self.root.trailingAnchor],
        [self.content.bottomAnchor constraintEqualToAnchor:self.root.bottomAnchor],

        [self.openButton.leadingAnchor constraintEqualToAnchor:self.header.leadingAnchor constant:14],
        [self.openButton.centerYAnchor constraintEqualToAnchor:self.header.centerYAnchor],
        [self.saveButton.leadingAnchor constraintEqualToAnchor:self.openButton.trailingAnchor constant:6],
        [self.saveButton.centerYAnchor constraintEqualToAnchor:self.header.centerYAnchor],
        [self.modeControl.centerXAnchor constraintEqualToAnchor:self.header.centerXAnchor],
        [self.modeControl.centerYAnchor constraintEqualToAnchor:self.header.centerYAnchor],
        [self.themeButton.trailingAnchor constraintEqualToAnchor:self.header.trailingAnchor constant:-16],
        [self.themeButton.centerYAnchor constraintEqualToAnchor:self.header.centerYAnchor],
        [self.themeButton.widthAnchor constraintGreaterThanOrEqualToConstant:24],
        [self.themeButton.heightAnchor constraintGreaterThanOrEqualToConstant:24],

        [self.tabStack.leadingAnchor constraintEqualToAnchor:self.tabBar.leadingAnchor constant:10],
        [self.tabStack.trailingAnchor constraintEqualToAnchor:self.tabBar.trailingAnchor constant:-10],
        [self.tabStack.topAnchor constraintEqualToAnchor:self.tabBar.topAnchor constant:4],
        [self.tabStack.bottomAnchor constraintEqualToAnchor:self.tabBar.bottomAnchor constant:-4],
    ]];

    [self applyTheme:(self.dark ? @"dark" : @"light")];
    return self;
}

- (NSButton *)makeTextButton:(NSString *)title tooltip:(NSString *)tooltip action:(SEL)action {
    NSButton *button = [NSButton buttonWithTitle:title target:self action:action];
    button.translatesAutoresizingMaskIntoConstraints = NO;
    button.bezelStyle = NSBezelStyleRounded;
    button.controlSize = NSControlSizeSmall;
    button.toolTip = tooltip;
    return button;
}

- (NSImage *)themeSymbol:(BOOL)dark {
    NSString *name = dark ? @"sun.max" : @"moon";
    NSImage *image = nil;
    if (@available(macOS 11.0, *)) {
        image = [NSImage imageWithSystemSymbolName:name accessibilityDescription:@"Theme"];
    }
    if (!image) {
        image = [NSImage imageNamed:NSImageNameActionTemplate];
    }
    return image;
}

- (void)openClicked:(id)sender {
    mdv_rust_command(self.winId, 0, MDV_CMD_OPEN);
}

- (void)saveClicked:(id)sender {
    mdv_rust_command(self.winId, 0, MDV_CMD_SAVE);
}

- (void)themeClicked:(id)sender {
    mdv_rust_command(self.winId, 0, MDV_CMD_TOGGLE_THEME);
}

- (void)modeChanged:(NSSegmentedControl *)sender {
    int command = MDV_CMD_MODE_SPLIT;
    if (sender.selectedSegment == 0) {
        command = MDV_CMD_MODE_EDIT;
    } else if (sender.selectedSegment == 2) {
        command = MDV_CMD_MODE_PREVIEW;
    }
    mdv_rust_command(self.winId, 0, command);
}

- (void)tabClicked:(NSButton *)sender {
    mdv_rust_command(self.winId, (uint64_t)sender.tag, MDV_CMD_SELECT_TAB);
}

- (void)tabCloseClicked:(NSButton *)sender {
    mdv_rust_command(self.winId, (uint64_t)sender.tag, MDV_CMD_CLOSE_TAB);
}

- (void)addTabWithId:(uint64_t)tabId indexURI:(NSString *)uri {
    MDVTab *tab = [[MDVTab alloc] initWithWindow:self.winId tab:tabId indexURI:uri];
    [self.tabs setObject:tab forKey:@(tabId)];
    [self.tabOrder addObject:@(tabId)];

    [self.content addSubview:tab.webView];
    [NSLayoutConstraint activateConstraints:@[
        [tab.webView.leadingAnchor constraintEqualToAnchor:self.content.leadingAnchor],
        [tab.webView.trailingAnchor constraintEqualToAnchor:self.content.trailingAnchor],
        [tab.webView.topAnchor constraintEqualToAnchor:self.content.topAnchor],
        [tab.webView.bottomAnchor constraintEqualToAnchor:self.content.bottomAnchor],
    ]];

    NSView *item = [[NSView alloc] initWithFrame:NSZeroRect];
    item.wantsLayer = YES;
    item.layer.cornerRadius = 6;
    tab.tabItem = item;

    NSButton *title = [NSButton buttonWithTitle:@"" target:self action:@selector(tabClicked:)];
    title.bordered = NO;
    title.alignment = NSTextAlignmentLeft;
    title.cell.lineBreakMode = NSLineBreakByTruncatingTail;
    title.tag = (NSInteger)tabId;
    title.translatesAutoresizingMaskIntoConstraints = NO;
    tab.tabButton = title;

    NSButton *close = [NSButton buttonWithTitle:@"✕" target:self action:@selector(tabCloseClicked:)];
    close.bordered = NO;
    close.tag = (NSInteger)tabId;
    close.translatesAutoresizingMaskIntoConstraints = NO;
    tab.closeButton = close;

    [item addSubview:title];
    [item addSubview:close];
    [NSLayoutConstraint activateConstraints:@[
        [title.leadingAnchor constraintEqualToAnchor:item.leadingAnchor constant:8],
        [title.centerYAnchor constraintEqualToAnchor:item.centerYAnchor],
        [title.trailingAnchor constraintLessThanOrEqualToAnchor:close.leadingAnchor constant:-2],
        [close.trailingAnchor constraintEqualToAnchor:item.trailingAnchor constant:-4],
        [close.centerYAnchor constraintEqualToAnchor:item.centerYAnchor],
        [close.widthAnchor constraintEqualToConstant:16],
    ]];

    [self.tabStack addArrangedSubview:item];
    [self applyTabStyles];
    [self updateTabBarVisibility];
}

- (void)removeTabWithId:(uint64_t)tabId {
    MDVTab *tab = self.tabs[@(tabId)];
    if (!tab) {
        return;
    }
    [tab unwatch];
    [tab.webView removeFromSuperview];
    [tab.tabItem removeFromSuperview];
    [self.tabs removeObjectForKey:@(tabId)];
    [self.tabOrder removeObject:@(tabId)];
    [self applyTabStyles];
    [self updateTabBarVisibility];
}

- (void)selectTabWithId:(uint64_t)tabId {
    self.activeTab = tabId;
    for (NSNumber *key in self.tabs) {
        MDVTab *tab = self.tabs[key];
        tab.webView.hidden = tab.tabId != tabId;
    }
    [self applyTabStyles];
}

- (void)updateTabBarVisibility {
    BOOL visible = self.tabs.count > 1;
    self.tabBar.hidden = !visible;
    if (visible) {
        self.contentTopToHeader.active = NO;
        self.contentTopToTabs.active = YES;
    } else {
        self.contentTopToTabs.active = NO;
        self.contentTopToHeader.active = YES;
    }
}

- (void)applyTabStyles {
    NSColor *foreground = MDVForeground(self.dark);
    NSColor *muted = MDVMuted(self.dark);
    NSColor *group = MDVGroup(self.dark);
    NSFont *regular = [NSFont systemFontOfSize:12 weight:NSFontWeightRegular];
    NSFont *medium = [NSFont systemFontOfSize:12 weight:NSFontWeightMedium];

    for (NSNumber *key in self.tabOrder) {
        MDVTab *tab = self.tabs[key];
        if (!tab) {
            continue;
        }
        BOOL selected = tab.tabId == self.activeTab;
        tab.tabItem.layer.backgroundColor = selected ? group.CGColor : NSColor.clearColor.CGColor;
        NSDictionary *titleAttrs = @{
            NSForegroundColorAttributeName : selected ? foreground : muted,
            NSFontAttributeName : selected ? medium : regular,
        };
        NSString *title = tab.displayTitle ?: @"Untitled";
        if (tab.dirty) {
            title = [@"• " stringByAppendingString:title];
        }
        tab.tabButton.attributedTitle =
            [[NSAttributedString alloc] initWithString:title attributes:titleAttrs];
        NSDictionary *closeAttrs = @{
            NSForegroundColorAttributeName : muted,
            NSFontAttributeName : [NSFont systemFontOfSize:11 weight:NSFontWeightMedium],
        };
        tab.closeButton.attributedTitle =
            [[NSAttributedString alloc] initWithString:@"✕" attributes:closeAttrs];
        tab.closeButton.hidden = self.tabOrder.count <= 1;
    }
}

- (void)applyTheme:(NSString *)theme {
    if (gDebug) {
        fprintf(stderr, "mdview: native theme -> %s\n", theme.UTF8String);
    }
    self.dark = [theme isEqualToString:@"dark"];
    NSAppearanceName appearance = self.dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua;
    self.window.appearance = [NSAppearance appearanceNamed:appearance];
    self.window.backgroundColor = MDVBackground(self.dark);
    self.header.fillColor = MDVBackground(self.dark);
    self.tabBar.fillColor = MDVBackground(self.dark);
    self.themeButton.image = [self themeSymbol:self.dark];
    self.themeButton.contentTintColor = MDVForeground(self.dark);
    self.themeButton.toolTip = self.dark ? @"Switch to light theme (⇧⌘D)" : @"Switch to dark theme (⇧⌘D)";
    for (NSNumber *key in self.tabs) {
        MDVTab *tab = self.tabs[key];
        if (@available(macOS 12.0, *)) {
            tab.webView.underPageBackgroundColor = MDVBackground(self.dark);
        }
    }
    [self applyTabStyles];
}

- (void)syncMode:(NSString *)mode {
    NSInteger index = 1;
    if ([mode isEqualToString:@"edit"]) {
        index = 0;
    } else if ([mode isEqualToString:@"preview"]) {
        index = 2;
    }
    if (self.modeControl.selectedSegment != index) {
        self.modeControl.selectedSegment = index;
    }
    self.modeControl.enabled = self.hasDoc;
}

- (void)setDocState:(BOOL)hasDoc hasPath:(BOOL)hasPath dirty:(BOOL)dirty {
    self.hasDoc = hasDoc;
    self.hasPath = hasPath;
    self.saveButton.enabled = hasDoc;
    self.modeControl.enabled = hasDoc;
    self.window.documentEdited = dirty;
}

/* -- NSWindowDelegate ------------------------------------------------------ */

- (BOOL)windowShouldClose:(NSWindow *)sender {
    if (self.forceClose) {
        return YES;
    }
    mdv_rust_window_should_close(self.winId);
    return NO;
}

@end

/* ------------------------------------------------------------------------- *
 * Global registry
 * ------------------------------------------------------------------------- */

static NSMutableDictionary<NSNumber *, MDVWindow *> *gWindows;
static MDVAppDelegate *gDelegate;

static MDVWindow *MDVWindowFor(uint64_t win) {
    return gWindows[@(win)];
}

/* ------------------------------------------------------------------------- *
 * Application delegate: menus and lifecycle
 * ------------------------------------------------------------------------- */

@interface MDVAppDelegate : NSObject <NSApplicationDelegate, NSMenuItemValidation>
@property (nonatomic, strong) NSMutableArray<NSURL *> *pendingURLs;
@property (nonatomic, assign) BOOL launched;
@end

@implementation MDVAppDelegate

- (instancetype)init {
    self = [super init];
    if (self) {
        _pendingURLs = [NSMutableArray array];
    }
    return self;
}

- (NSMenuItem *)addRustItem:(NSMenu *)menu
                      title:(NSString *)title
                        key:(NSString *)key
                        tag:(int)tag {
    return [self addRustItem:menu title:title key:key tag:tag modifiers:NSEventModifierFlagCommand];
}

- (NSMenuItem *)addRustItem:(NSMenu *)menu
                      title:(NSString *)title
                        key:(NSString *)key
                        tag:(int)tag
                  modifiers:(NSEventModifierFlags)modifiers {
    NSMenuItem *item = [menu addItemWithTitle:title action:@selector(rustCommand:) keyEquivalent:key ?: @""];
    item.target = self;
    item.tag = tag;
    if (key.length > 0) {
        item.keyEquivalentModifierMask = modifiers;
    }
    return item;
}

- (void)buildMenu {
    NSMenu *mainMenu = [[NSMenu alloc] init];

    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:appItem];
    NSMenu *appMenu = [[NSMenu alloc] init];
    appItem.submenu = appMenu;
    [self addRustItem:appMenu title:@"About Markdown Viewer" key:@"" tag:MDV_CMD_ABOUT];
    [appMenu addItem:[NSMenuItem separatorItem]];
    NSMenuItem *servicesItem = [[NSMenuItem alloc] initWithTitle:@"Services" action:nil keyEquivalent:@""];
    NSMenu *servicesMenu = [[NSMenu alloc] init];
    servicesItem.submenu = servicesMenu;
    [appMenu addItem:servicesItem];
    NSApp.servicesMenu = servicesMenu;
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"Hide Markdown Viewer" action:@selector(hide:) keyEquivalent:@"h"];
    NSMenuItem *hideOthers = [appMenu addItemWithTitle:@"Hide Others"
                                                action:@selector(hideOtherApplications:)
                                         keyEquivalent:@"h"];
    hideOthers.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagOption;
    [appMenu addItemWithTitle:@"Show All" action:@selector(unhideAllApplications:) keyEquivalent:@""];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"Quit Markdown Viewer" action:@selector(terminate:) keyEquivalent:@"q"];

    NSMenuItem *fileItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:fileItem];
    NSMenu *fileMenu = [[NSMenu alloc] initWithTitle:@"File"];
    fileItem.submenu = fileMenu;
    [self addRustItem:fileMenu title:@"New" key:@"n" tag:MDV_CMD_NEW];
    [self addRustItem:fileMenu title:@"Open…" key:@"o" tag:MDV_CMD_OPEN];
    [fileMenu addItem:[NSMenuItem separatorItem]];
    [self addRustItem:fileMenu title:@"Save" key:@"s" tag:MDV_CMD_SAVE];
    [self addRustItem:fileMenu
                title:@"Save As…"
                  key:@"S"
                  tag:MDV_CMD_SAVE_AS
            modifiers:NSEventModifierFlagCommand | NSEventModifierFlagShift];
    [self addRustItem:fileMenu title:@"Reload from Disk" key:@"r" tag:MDV_CMD_RELOAD];
    [self addRustItem:fileMenu title:@"Export as HTML…" key:@"e" tag:MDV_CMD_EXPORT];
    [fileMenu addItem:[NSMenuItem separatorItem]];
    [self addRustItem:fileMenu title:@"Close" key:@"w" tag:MDV_CMD_CLOSE_TAB];

    NSMenuItem *editItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:editItem];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"Edit"];
    editItem.submenu = editMenu;
    [self addRustItem:editMenu title:@"Undo" key:@"z" tag:MDV_CMD_UNDO];
    [self addRustItem:editMenu
                title:@"Redo"
                  key:@"Z"
                  tag:MDV_CMD_REDO
            modifiers:NSEventModifierFlagCommand | NSEventModifierFlagShift];
    [editMenu addItem:[NSMenuItem separatorItem]];
    [editMenu addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
    [self addRustItem:editMenu title:@"Select All" key:@"a" tag:MDV_CMD_SELECT_ALL];

    NSMenuItem *viewItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:viewItem];
    NSMenu *viewMenu = [[NSMenu alloc] initWithTitle:@"View"];
    viewItem.submenu = viewMenu;
    [self addRustItem:viewMenu title:@"Editor Only" key:@"1" tag:MDV_CMD_MODE_EDIT];
    [self addRustItem:viewMenu title:@"Split View" key:@"2" tag:MDV_CMD_MODE_SPLIT];
    [self addRustItem:viewMenu title:@"Preview Only" key:@"3" tag:MDV_CMD_MODE_PREVIEW];
    [viewMenu addItem:[NSMenuItem separatorItem]];
    [self addRustItem:viewMenu
                title:@"Toggle Light / Dark Theme"
                  key:@"D"
                  tag:MDV_CMD_TOGGLE_THEME
            modifiers:NSEventModifierFlagCommand | NSEventModifierFlagShift];
    [self addRustItem:viewMenu title:@"Zoom In" key:@"+" tag:MDV_CMD_ZOOM_IN];
    [self addRustItem:viewMenu title:@"Zoom Out" key:@"-" tag:MDV_CMD_ZOOM_OUT];
    [self addRustItem:viewMenu title:@"Actual Size" key:@"0" tag:MDV_CMD_ZOOM_RESET];
    [viewMenu addItem:[NSMenuItem separatorItem]];
    NSMenuItem *fullscreen =
        [self addRustItem:viewMenu
                    title:@"Toggle Full Screen"
                      key:@"f"
                      tag:MDV_CMD_FULLSCREEN
                modifiers:NSEventModifierFlagCommand | NSEventModifierFlagControl];
    (void)fullscreen;
    [self addRustItem:viewMenu title:@"Keyboard Shortcuts" key:@"" tag:MDV_CMD_SHORTCUTS];

    NSMenuItem *windowItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:windowItem];
    NSMenu *windowMenu = [[NSMenu alloc] initWithTitle:@"Window"];
    windowItem.submenu = windowMenu;
    [windowMenu addItemWithTitle:@"Minimize" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    [windowMenu addItemWithTitle:@"Zoom" action:@selector(performZoom:) keyEquivalent:@""];
    [windowMenu addItem:[NSMenuItem separatorItem]];
    [windowMenu addItemWithTitle:@"Bring All to Front" action:@selector(arrangeInFront:) keyEquivalent:@""];
    NSApp.windowsMenu = windowMenu;

    NSMenuItem *helpItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:helpItem];
    NSMenu *helpMenu = [[NSMenu alloc] initWithTitle:@"Help"];
    helpItem.submenu = helpMenu;
    [self addRustItem:helpMenu title:@"Keyboard Shortcuts" key:@"" tag:MDV_CMD_SHORTCUTS];

    NSApp.mainMenu = mainMenu;
}

- (void)rustCommand:(NSMenuItem *)sender {
    mdv_rust_command(MDV_WIN, 0, (int)sender.tag);
}

- (BOOL)validateMenuItem:(NSMenuItem *)item {
    if (item.action != @selector(rustCommand:)) {
        return YES;
    }
    switch (item.tag) {
        case MDV_CMD_SAVE:
        case MDV_CMD_SAVE_AS:
        case MDV_CMD_EXPORT: {
            MDVWindow *window = MDVWindowFor(MDV_WIN);
            return window.hasDoc;
        }
        case MDV_CMD_RELOAD: {
            MDVWindow *window = MDVWindowFor(MDV_WIN);
            return window.hasDoc && window.hasPath;
        }
        case MDV_CMD_MODE_EDIT:
        case MDV_CMD_MODE_SPLIT:
        case MDV_CMD_MODE_PREVIEW: {
            MDVWindow *window = MDVWindowFor(MDV_WIN);
            return window.hasDoc;
        }
        default:
            return YES;
    }
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    gWindows = [NSMutableDictionary dictionary];
    [self buildMenu];
    self.launched = YES;

    [NSApp activateIgnoringOtherApps:YES];
    mdv_rust_launch();

    for (NSURL *url in self.pendingURLs) {
        if (url.isFileURL) {
            mdv_rust_open_uri(url.absoluteString.UTF8String);
        }
    }
    [self.pendingURLs removeAllObjects];

    [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown
                                          handler:^NSEvent *(NSEvent *event) {
                                              NSEventModifierFlags relevant =
                                                  event.modifierFlags &
                                                  (NSEventModifierFlagCommand | NSEventModifierFlagControl |
                                                   NSEventModifierFlagOption | NSEventModifierFlagShift);
                                              // F11 keeps working like on Linux.
                                              if (event.keyCode == 103 && relevant == 0) {
                                                  mdv_rust_command(MDV_WIN, 0, MDV_CMD_FULLSCREEN);
                                                  return nil;
                                              }
                                              return event;
                                          }];
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
    return YES;
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    // 1: nothing unsaved, quit now. 0: a save/discard sheet is open; the quit is
    // postponed until Rust has saved everything, then Rust calls
    // mdv_app_terminate() again. -1: busy, stay open.
    int decision = mdv_rust_quit_request();
    if (decision == 1) {
        // Let the windows close without a second save prompt during teardown.
        for (MDVWindow *window in gWindows.allValues) {
            window.forceClose = YES;
        }
        return NSTerminateNow;
    }
    return NSTerminateCancel;
}

- (void)application:(NSApplication *)application openURLs:(NSArray<NSURL *> *)urls {
    for (NSURL *url in urls) {
        if (url.isFileURL) {
            if (self.launched) {
                mdv_rust_open_uri(url.absoluteString.UTF8String);
            } else {
                [self.pendingURLs addObject:url];
            }
        }
    }
}

@end

/* ------------------------------------------------------------------------- *
 * Shell entry points
 * ------------------------------------------------------------------------- */

void mdv_run_app(int debug) {
    gDebug = debug != 0;
    @autoreleasepool {
        NSApplication *application = [NSApplication sharedApplication];
        [application setActivationPolicy:NSApplicationActivationPolicyRegular];
        gDelegate = [[MDVAppDelegate alloc] init];
        application.delegate = gDelegate;
        [application run];
    }
}

void mdv_window_create(uint64_t win) {
    if (!gWindows) {
        gWindows = [NSMutableDictionary dictionary];
    }
    MDVWindow *window = [[MDVWindow alloc] initWithId:win];
    gWindows[@(win)] = window;
    [window.window makeKeyAndOrderFront:nil];
    [window selectTabWithId:0];
    if (gDebug) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(700 * NSEC_PER_MSEC)),
                       dispatch_get_main_queue(), ^{
                           fprintf(stderr,
                                   "mdview: layout window=%s header=%s tabs=%s content=%s "
                                   "mode=%s themeButton=%s tabItems=%lu\n",
                                   NSStringFromRect(window.window.frame).UTF8String,
                                   NSStringFromRect(window.header.frame).UTF8String,
                                   NSStringFromRect(window.tabBar.frame).UTF8String,
                                   NSStringFromRect(window.content.frame).UTF8String,
                                   NSStringFromRect(window.modeControl.frame).UTF8String,
                                   NSStringFromRect(window.themeButton.frame).UTF8String,
                                   (unsigned long)window.tabs.count);
                       });
    }
}

void mdv_window_present(uint64_t win) {
    MDVWindow *window = MDVWindowFor(win);
    [window.window makeKeyAndOrderFront:nil];
}

void mdv_window_close(uint64_t win) {
    MDVWindow *window = MDVWindowFor(win);
    window.forceClose = YES;
    [window.window close];
}

void mdv_window_set_title(uint64_t win, const char *title) {
    MDVWindow *window = MDVWindowFor(win);
    window.window.title = MDVString(title) ?: @"Markdown Viewer";
}

void mdv_window_toggle_fullscreen(uint64_t win) {
    MDVWindow *window = MDVWindowFor(win);
    [window.window toggleFullScreen:nil];
}

void mdv_window_set_doc_state(uint64_t win, int has_doc, int has_path, int dirty) {
    MDVWindow *window = MDVWindowFor(win);
    window.hasPath = has_path != 0;
    [window setDocState:has_doc != 0 hasPath:has_path != 0 dirty:dirty != 0];
}

void mdv_window_sync_mode(uint64_t win, const char *mode) {
    MDVWindow *window = MDVWindowFor(win);
    [window syncMode:MDVString(mode) ?: @"split"];
}

void mdv_window_apply_theme(uint64_t win, const char *theme) {
    MDVWindow *window = MDVWindowFor(win);
    [window applyTheme:MDVString(theme) ?: @"light"];
}

void mdv_tab_create(uint64_t win, uint64_t tab, const char *index_uri) {
    MDVWindow *window = MDVWindowFor(win);
    [window addTabWithId:tab indexURI:MDVString(index_uri) ?: @""];
}

void mdv_tab_load(uint64_t win, uint64_t tab, const char *uri) {
    MDVTab *view = MDVWindowFor(win).tabs[@(tab)];
    [view loadURI:MDVString(uri) ?: @""];
}

void mdv_tab_remove(uint64_t win, uint64_t tab) {
    [MDVWindowFor(win) removeTabWithId:tab];
}

void mdv_tab_select(uint64_t win, uint64_t tab) {
    [MDVWindowFor(win) selectTabWithId:tab];
}

void mdv_tab_update(uint64_t win, uint64_t tab, const char *title, int dirty, const char *tooltip) {
    MDVWindow *window = MDVWindowFor(win);
    MDVTab *view = window.tabs[@(tab)];
    if (!view) {
        return;
    }
    view.displayTitle = MDVString(title) ?: @"Untitled";
    view.dirty = dirty != 0;
    view.tabButton.toolTip = MDVString(tooltip);
    view.tabItem.toolTip = MDVString(tooltip);
    [window applyTabStyles];
}

void mdv_tab_set_bar_visible(uint64_t win, int visible) {
    MDVWindow *window = MDVWindowFor(win);
    if (window) {
        // The bar shows exactly when there is more than one tab; keep the
        // content-top constraint in sync with the actual tab count.
        [window updateTabBarVisibility];
        (void)visible;
    }
}

void mdv_tab_set_zoom(uint64_t win, uint64_t tab, double zoom) {
    MDVTab *view = MDVWindowFor(win).tabs[@(tab)];
    view.webView.pageZoom = zoom;
}

void mdv_tab_set_background(uint64_t win, uint64_t tab, const char *color) {
    MDVTab *view = MDVWindowFor(win).tabs[@(tab)];
    if (@available(macOS 12.0, *)) {
        view.webView.underPageBackgroundColor = MDVColorFromHex(MDVString(color));
    }
}

void mdv_tab_focus(uint64_t win, uint64_t tab) {
    MDVWindow *window = MDVWindowFor(win);
    MDVTab *view = window.tabs[@(tab)];
    if (view) {
        [window.window makeFirstResponder:view.webView];
    }
}

void mdv_tab_eval(uint64_t win, uint64_t tab, const char *script, uint64_t req, int return_string) {
    MDVTab *view = MDVWindowFor(win).tabs[@(tab)];
    if (!view) {
        mdv_rust_js_result(req, NULL, 0);
        return;
    }
    [view evaluate:MDVString(script) ?: @"" request:req returnString:return_string != 0];
}

void mdv_tab_watch(uint64_t win, uint64_t tab, const char *path) {
    MDVTab *view = MDVWindowFor(win).tabs[@(tab)];
    [view watchPath:MDVString(path)];
}

void mdv_tab_unwatch(uint64_t win, uint64_t tab) {
    MDVTab *view = MDVWindowFor(win).tabs[@(tab)];
    [view unwatch];
}

/* -- Panels ---------------------------------------------------------------- */

void mdv_dialog_open(uint64_t win, uint64_t req, const char *dir) {
    MDVWindow *window = MDVWindowFor(win);
    if (!window) {
        mdv_rust_dialog_path(req, NULL);
        return;
    }
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = YES;
    panel.canChooseDirectories = NO;
    panel.allowsMultipleSelection = NO;
    // Like the GTK chooser's "All files" filter, the panel does not restrict
    // the selection; unsupported files simply open as plain Markdown.
    NSString *directory = MDVString(dir);
    if (directory.isAbsolutePath) {
        panel.directoryURL = [NSURL fileURLWithPath:directory isDirectory:YES];
    }
    [panel beginSheetModalForWindow:window.window
                  completionHandler:^(NSModalResponse response) {
                      NSString *path = response == NSModalResponseOK ? panel.URL.path : nil;
                      mdv_rust_dialog_path(req, path.UTF8String);
                  }];
}

void mdv_dialog_save(uint64_t win, uint64_t req, const char *dir, const char *name,
                     const char *ext, const char *title) {
    MDVWindow *window = MDVWindowFor(win);
    if (!window) {
        mdv_rust_dialog_path(req, NULL);
        return;
    }
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.title = MDVString(title) ?: @"Save";
    NSString *suggested = MDVString(name) ?: @"Untitled.md";
    panel.nameFieldStringValue = suggested;
    (void)ext;
    panel.canCreateDirectories = YES;
    panel.extensionHidden = NO;
    NSString *directory = MDVString(dir);
    if (directory.isAbsolutePath) {
        panel.directoryURL = [NSURL fileURLWithPath:directory isDirectory:YES];
    }
    [panel beginSheetModalForWindow:window.window
                  completionHandler:^(NSModalResponse response) {
                      NSString *path = response == NSModalResponseOK ? panel.URL.path : nil;
                      mdv_rust_dialog_path(req, path.UTF8String);
                  }];
}

void mdv_dialog_confirm(uint64_t win, uint64_t req, const char *title, const char *detail,
                        const char *accept, const char *reject, const char *cancel) {
    MDVWindow *window = MDVWindowFor(win);
    if (!window) {
        mdv_rust_dialog_answer(req, 0);
        return;
    }
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = MDVString(title) ?: @"";
    alert.informativeText = MDVString(detail) ?: @"";
    alert.alertStyle = NSAlertStyleWarning;
    [alert addButtonWithTitle:MDVString(accept) ?: @"Save"];
    [alert addButtonWithTitle:MDVString(reject) ?: @"Discard"];
    [alert addButtonWithTitle:MDVString(cancel) ?: @"Cancel"];
    [alert beginSheetModalForWindow:window.window
                  completionHandler:^(NSModalResponse response) {
                      int answer = 0;
                      if (response == NSAlertFirstButtonReturn) {
                          answer = 2;
                      } else if (response == NSAlertSecondButtonReturn) {
                          answer = 1;
                      }
                      mdv_rust_dialog_answer(req, answer);
                  }];
}

void mdv_dialog_alert(uint64_t win, const char *title, const char *detail) {
    MDVWindow *window = MDVWindowFor(win);
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = MDVString(title) ?: @"";
    alert.informativeText = MDVString(detail) ?: @"";
    alert.alertStyle = NSAlertStyleWarning;
    [alert addButtonWithTitle:@"OK"];
    if (window) {
        [alert beginSheetModalForWindow:window.window
                      completionHandler:^(NSModalResponse response) {
                          (void)response;
                      }];
    } else {
        [alert runModal];
    }
}

void mdv_show_about(const char *version) {
    NSDictionary *options = @{
        NSAboutPanelOptionApplicationName : @"Markdown Viewer",
        NSAboutPanelOptionApplicationVersion : MDVString(version) ?: @"",
        NSAboutPanelOptionCredits : [[NSAttributedString alloc]
            initWithString:@"A fast, native Markdown and CSV reader and editor with live "
                             @"Mermaid diagrams, LaTeX math, CSV tables and a split preview.\n\n"
                             @"MIT licensed."],
    };
    [NSApp orderFrontStandardAboutPanelWithOptions:options];
}

void mdv_open_external(const char *uri) {
    NSURL *url = [NSURL URLWithString:MDVString(uri) ?: @""];
    if (url) {
        [[NSWorkspace sharedWorkspace] openURL:url];
    }
}

int mdv_system_is_dark(void) {
    NSAppearance *appearance = [NSApp effectiveAppearance];
    if (!appearance) {
        return 0;
    }
    NSAppearanceName best = [appearance
        bestMatchFromAppearancesWithNames:@[ NSAppearanceNameDarkAqua, NSAppearanceNameAqua ]];
    return [best isEqualToString:NSAppearanceNameDarkAqua] ? 1 : 0;
}

void mdv_app_terminate(void) {
    // Never terminate synchronously: callers may be inside a Rust callback and
    // AppKit would re-enter Rust through applicationShouldTerminate.
    dispatch_async(dispatch_get_main_queue(), ^{
        [NSApp terminate:nil];
    });
}

void mdv_later(uint64_t req, int ms) {
    int64_t delay = (int64_t)ms * (int64_t)NSEC_PER_MSEC;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delay), dispatch_get_main_queue(), ^{
        mdv_rust_timer(req);
    });
}

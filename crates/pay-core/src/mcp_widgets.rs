pub const MCP_WIDGET_URI_QR_CHECKOUT: &str = "ui://pay-personal/qr-checkout.html";
pub const MCP_WIDGET_URI_DASHBOARD: &str = "ui://pay-personal/dashboard.html";
pub const MCP_WIDGET_URI_SHOP_STUDIO: &str = "ui://pay-personal/shop-studio.html";
pub const MCP_APP_MIME: &str = "text/html;profile=mcp-app";

const QR_CHECKOUT_HTML: &str = include_str!("widgets/qr-checkout.html");
const DASHBOARD_HTML: &str = include_str!("widgets/dashboard.html");
const SHOP_STUDIO_HTML: &str = include_str!("widgets/shop-studio.html");

pub fn get_mcp_widget_html(uri: &str) -> Option<&'static str> {
    match uri {
        MCP_WIDGET_URI_QR_CHECKOUT => Some(QR_CHECKOUT_HTML),
        MCP_WIDGET_URI_DASHBOARD => Some(DASHBOARD_HTML),
        MCP_WIDGET_URI_SHOP_STUDIO => Some(SHOP_STUDIO_HTML),
        _ => None,
    }
}

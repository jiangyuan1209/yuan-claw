import React, { useState, useEffect, useCallback } from "react";
import { Modal, Form, Input, Select, Button, Typography, Alert, message, Spin, Divider } from "antd";
import { PlusOutlined, DeleteOutlined } from "@ant-design/icons";
import type { AppSettings, ConfigResponse, SecretHint } from "../types";

const { Text } = Typography;

interface SettingsModalProps {
    open: boolean;
    onClose: () => void;
}

/**
 * SettingsModal — settings.json 的读取 / 修改 / 写回。
 *
 * - 打开时 GET /api/config：非密钥字段原样展示；密钥字段只拿到掩码提示，
 *   输入框留空 = 保持原值，填新值 = 覆盖
 * - 保存时 PUT /api/config：模型 / 密钥 / 视觉 / STT / 百度搜索热生效；
 *   MCP 服务端列表变更会写盘，但需重启服务才能生效（连接在启动时建立）
 */
export const SettingsModal: React.FC<SettingsModalProps> = ({ open, onClose }) => {
    const [form] = Form.useForm<AppSettings>();
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [settingsPath, setSettingsPath] = useState("");
    const [secrets, setSecrets] = useState<ConfigResponse["secrets"] | null>(null);

    useEffect(() => {
        if (!open) return;
        setLoading(true);
        fetch("/api/config")
            .then(async (res) => {
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || "读取配置失败");
                return data as ConfigResponse;
            })
            .then((data) => {
                setSettingsPath(data.settingsPath);
                setSecrets(data.secrets);
                form.setFieldsValue({
                    ...data.config,
                    MODEL_API_KEY: "",
                    BAIDU_API_KEY: "",
                    MCP_SERVERS: data.config.MCP_SERVERS ?? [],
                });
            })
            .catch((err) => {
                message.error(`读取配置失败: ${err instanceof Error ? err.message : "未知错误"}`);
            })
            .finally(() => setLoading(false));
    }, [open, form]);

    const handleSave = useCallback(async () => {
        let values: AppSettings;
        try {
            values = await form.validateFields();
        } catch {
            return;
        }

        const payload: AppSettings = { ...values };
        // 密钥留空 = 保持原值，不发送（服务端合并时同样兜底）
        if (!payload.MODEL_API_KEY) delete payload.MODEL_API_KEY;
        if (!payload.BAIDU_API_KEY) delete payload.BAIDU_API_KEY;

        setSaving(true);
        try {
            const res = await fetch("/api/config", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || "保存失败");

            if (data.restartRequired) {
                message.success("已保存：模型相关配置已生效；MCP 改动需重启服务后生效", 6);
            } else {
                message.success("已保存，配置已生效");
            }
            onClose();
        } catch (err) {
            message.error(`保存失败: ${err instanceof Error ? err.message : "未知错误"}`);
        } finally {
            setSaving(false);
        }
    }, [form, onClose]);

    const secretPlaceholder = (hint: SecretHint | undefined) =>
        hint?.set ? `已设置（${hint.hint}），留空保持不变` : "未设置";

    return (
        <Modal
            title="设置"
            open={open}
            onCancel={onClose}
            onOk={handleSave}
            okText="保存"
            cancelText="取消"
            confirmLoading={saving}
            width={640}
        >
            <Spin spinning={loading}>
                <Form form={form} layout="vertical">
                    <Divider orientation="left" plain style={{ margin: "4px 0 12px" }}>
                        模型
                    </Divider>
                    <Form.Item label="模型名称" name="MODEL_NAME">
                        <Input placeholder="如 gpt-4o-mini / qwen-plus" />
                    </Form.Item>
                    <Form.Item label="API Base URL" name="MODEL_BASE_URL">
                        <Input placeholder="OpenAI 兼容端点，如 https://dashscope.aliyuncs.com/compatible-mode/v1" />
                    </Form.Item>
                    <Form.Item label="API Key" name="MODEL_API_KEY">
                        <Input.Password
                            placeholder={secretPlaceholder(secrets?.MODEL_API_KEY)}
                            autoComplete="new-password"
                        />
                    </Form.Item>

                    <Divider orientation="left" plain style={{ margin: "4px 0 12px" }}>
                        视觉与语音
                    </Divider>
                    <Form.Item label="视觉模型（图片 OCR）" name="VISION_MODEL">
                        <Input placeholder="缺省 qwen-vl-plus" />
                    </Form.Item>
                    <Form.Item label="语音识别模型（STT）" name="STT_MODEL">
                        <Input placeholder="缺省 fun-asr-realtime" />
                    </Form.Item>

                    <Divider orientation="left" plain style={{ margin: "4px 0 12px" }}>
                        百度搜索（web_search 工具）
                    </Divider>
                    <Form.Item label="百度 API URL" name="BAIDU_API_URL">
                        <Input placeholder="可选，不填使用默认端点" />
                    </Form.Item>
                    <Form.Item label="百度 API Key" name="BAIDU_API_KEY">
                        <Input.Password
                            placeholder={secretPlaceholder(secrets?.BAIDU_API_KEY)}
                            autoComplete="new-password"
                        />
                    </Form.Item>

                    <Divider orientation="left" plain style={{ margin: "4px 0 12px" }}>
                        MCP 服务端
                    </Divider>
                    <Alert
                        type="info"
                        showIcon
                        message="MCP 列表的修改会写入配置文件，但需重启服务后才能生效"
                        style={{ marginBottom: 12 }}
                    />
                    <Form.List name="MCP_SERVERS">
                        {(fields, { add, remove }) => (
                            <>
                                {fields.map(({ key, name, ...restField }) => (
                                    <div
                                        key={key}
                                        style={{
                                            display: "flex",
                                            gap: 8,
                                            alignItems: "baseline",
                                            marginBottom: 8,
                                        }}
                                    >
                                        <Form.Item
                                            {...restField}
                                            name={[name, "name"]}
                                            rules={[{ required: true, message: "请输入名称" }]}
                                            style={{ flex: "0 0 120px", marginBottom: 0 }}
                                        >
                                            <Input placeholder="名称" />
                                        </Form.Item>
                                        <Form.Item
                                            {...restField}
                                            name={[name, "url"]}
                                            rules={[{ required: true, message: "请输入 URL" }]}
                                            style={{ flex: 1, marginBottom: 0 }}
                                        >
                                            <Input placeholder="http://localhost:8086/sse" />
                                        </Form.Item>
                                        <Form.Item
                                            {...restField}
                                            name={[name, "transport"]}
                                            style={{ flex: "0 0 150px", marginBottom: 0 }}
                                        >
                                            <Select
                                                placeholder="sse"
                                                options={[
                                                    { value: "sse", label: "sse" },
                                                    { value: "streamable-http", label: "streamable-http" },
                                                ]}
                                            />
                                        </Form.Item>
                                        <Button
                                            type="text"
                                            danger
                                            icon={<DeleteOutlined />}
                                            onClick={() => remove(name)}
                                        />
                                    </div>
                                ))}
                                <Button
                                    type="dashed"
                                    block
                                    icon={<PlusOutlined />}
                                    onClick={() => add({ name: "", url: "", transport: "sse" })}
                                >
                                    添加 MCP 服务端
                                </Button>
                            </>
                        )}
                    </Form.List>
                </Form>
                {settingsPath && (
                    <Text type="secondary" style={{ fontSize: 12, display: "block", marginTop: 12 }}>
                        配置文件：{settingsPath}
                    </Text>
                )}
            </Spin>
        </Modal>
    );
};